import { spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type {
  ClientNotification,
  ClientRequest,
  InitializeParams,
  InitializeResponse,
  RequestId,
  ServerNotification,
  ServerRequest,
} from "./generated/index.js";
import type {
  CommandExecutionApprovalDecision,
  FileChangeApprovalDecision,
  Turn,
  TurnCompletedNotification,
  TurnError,
  TurnStartParams,
  TurnStartResponse,
} from "./generated/v2/index.js";

const OVERLOADED_ERROR_CODE = -32001;

export interface CodexClientOptions {
  /** Command used to launch the app-server child process (stdio mode). */
  command?: string[];
  /**
   * Transport endpoint: "stdio" (default, spawns the command), "ws://host:port",
   * or "unix://<path>" (WebSocket over the app-server control socket).
   * Defaults to the CODEX_ENDPOINT environment variable.
   */
  endpoint?: string;
  clientInfo?: { name: string; title?: string; version: string };
  /** Per-request timeout in milliseconds. */
  requestTimeoutMs?: number;
  /** Timeout for the initialize handshake (child cold starts can be slow). */
  handshakeTimeoutMs?: number;
  /** Retries for server error -32001 (Server overloaded; retry later.). */
  overloadRetries?: number;
  /** Base delay for the exponential backoff between overload retries. */
  overloadBaseDelayMs?: number;
  /** WebSocket handshake open timeout in milliseconds (default 10s). */
  openTimeoutMs?: number;
  /** Called for every server notification. */
  onNotification?: (notification: ServerNotification) => void;
  /**
   * Custom handler for server-to-client requests. Return the JSON-RPC result.
   * When omitted, approvals are declined and unknown requests get -32601.
   */
  handleServerRequest?: (request: ServerRequest) => unknown | Promise<unknown>;
  /** Called when a transport line fails to parse as JSON-RPC (purity observability). */
  onFramingError?: (line: string, error: unknown) => void;
}

export class CodexClientError extends Error {
  constructor(
    message: string,
    readonly code?: number | string,
  ) {
    super(message);
    this.name = "CodexClientError";
  }
}

/** Where to connect: a spawned stdio child or a WebSocket endpoint. */
export type ResolvedEndpoint =
  | { kind: "stdio" }
  | { kind: "websocket"; url: string };

/**
 * Resolve the transport endpoint. Accepted forms: empty or "stdio" (spawn the
 * command), "ws://host:port" / "wss://...", or "unix://<path>" (mapped to
 * Bun's ws+unix:// scheme for WebSocket over a Unix domain socket). A bare
 * "unix://" maps to the default control socket under $CODEX_HOME.
 */
export function resolveEndpoint(explicit?: string): ResolvedEndpoint {
  const raw = (explicit ?? process.env.CODEX_ENDPOINT ?? "").trim();
  if (raw === "" || raw === "stdio") return { kind: "stdio" };
  if (raw.startsWith("unix://")) {
    const path = raw.slice("unix://".length);
    const resolved =
      path === ""
        ? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "app-server-control", "app-server-control.sock")
        : path;
    // Bun's ws+unix URLs cannot carry whitespace in the path component —
    // reject early with a message naming the endpoint instead of a generic
    // "cannot reach" later.
    if (/\s/.test(resolved)) {
      throw new CodexClientError(
        `unsupported CODEX_ENDPOINT: unix socket paths must not contain whitespace (${resolved})`,
      );
    }
    return { kind: "websocket", url: `ws+unix://${resolved}` };
  }
  if (raw.startsWith("ws://") || raw.startsWith("wss://")) {
    return { kind: "websocket", url: raw };
  }
  throw new CodexClientError(`unsupported CODEX_ENDPOINT: ${raw}`);
}

interface TransportHandlers {
  /** One parsed transport line (one JSON-RPC message). */
  onLine: (line: string) => void;
  /** The transport died; all waits must fail with this cause. */
  onFail: (error: CodexClientError) => void;
}

interface CodexTransport {
  /** Attach handlers; resolves once the transport is established. */
  attach(handlers: TransportHandlers): Promise<void>;
  /** Write one JSON-RPC message (already serialized, no newline). */
  write(line: string): void;
  /** Tear the transport down; resolves when fully closed. */
  close(): Promise<void>;
}

/** Spawns a child process and speaks newline-delimited JSON over stdio. */
export class StdioChildTransport implements CodexTransport {
  child: ChildProcess | null = null;
  private failed = false;

  constructor(private readonly command: string[]) {}

  attach(handlers: TransportHandlers): Promise<void> {
    const child = spawn(this.command[0], this.command.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    // Spawn errors (ENOENT) and crashes surface through onFail so pending
    // requests reject instead of hanging; attach itself stays synchronous.
    child.on("error", (error) => {
      this.failed = true;
      handlers.onFail(new CodexClientError(`app-server process error: ${error.message}`));
    });
    child.on("exit", (code, signal) => {
      this.failed = true;
      handlers.onFail(
        new CodexClientError(`app-server exited unexpectedly (code=${code} signal=${signal})`),
      );
    });
    // EPIPE from writing to a dead child must be a handled event, not an
    // uncaught exception that kills the host process.
    child.stdin?.on("error", (error) => {
      this.failed = true;
      handlers.onFail(new CodexClientError(`app-server stdin error: ${error.message}`));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[app-server] ${chunk}`);
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line: string) => handlers.onLine(line));
    return Promise.resolve();
  }

  write(line: string): void {
    const child = this.child;
    if (!child?.stdin?.writable) {
      return;
    }
    child.stdin.write(`${line}\n`);
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child || this.failed) return;
    this.failed = true;
    child.stdin?.end();
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    child.kill("SIGTERM");
    const grace = setTimeout(() => child.kill("SIGKILL"), 2_000);
    await exited;
    clearTimeout(grace);
  }
}

/**
 * Speaks one JSON-RPC message per WebSocket text frame over ws:// or
 * ws+unix:// (Bun's native WebSocket covers both).
 */
export class WebSocketTransport implements CodexTransport {
  private ws: WebSocket | null = null;
  private handlers: TransportHandlers | null = null;
  private closedByUs = false;
  private readonly openTimeoutMs: number;

  constructor(private readonly url: string, openTimeoutMs: number = 10_000) {
    this.openTimeoutMs = openTimeoutMs;
  }

  attach(handlers: TransportHandlers): Promise<void> {
    this.handlers = handlers;
    return new Promise<void>((resolve, reject) => {
      let opened = false;
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (!opened) {
          try { ws.close(); } catch { /* already closing */ }
          reject(new CodexClientError(`endpoint ${this.url} did not open within ${this.openTimeoutMs}ms`));
        }
      }, this.openTimeoutMs);
      ws.addEventListener("open", () => {
        opened = true;
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("message", (event) => {
        const text = String((event as MessageEvent).data);
        handlers.onLine(text.endsWith("\n") ? text.slice(0, -1) : text);
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        if (!opened) {
          reject(new CodexClientError(`cannot reach endpoint ${this.url}`));
          return;
        }
        handlers.onFail(new CodexClientError(`websocket endpoint ${this.url} error`));
      });
      ws.addEventListener("close", () => {
        if (!this.closedByUs) {
          handlers.onFail(
            new CodexClientError(`websocket endpoint ${this.url} closed unexpectedly`),
          );
        }
      });
    });
  }

  write(line: string): void {
    if (!this.ws || this.ws.readyState !== 1) {
      this.handlers?.onFail(
        new CodexClientError(`websocket endpoint ${this.url} is not open for writes`),
      );
      return;
    }
    this.ws.send(line);
  }

  close(): Promise<void> {
    this.closedByUs = true;
    const ws = this.ws;
    if (!ws || ws.readyState === 3) return Promise.resolve();
    try { ws.close(); } catch { /* already closing */ }
    return new Promise<void>((resolve) => {
      const deadline = setTimeout(resolve, 2_000);
      ws.addEventListener("close", () => {
        clearTimeout(deadline);
        resolve();
      });
    });
  }
}

interface PendingEntry {
  method: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (error: CodexClientError) => void;
}

const approvalMethods: ReadonlySet<ServerRequest["method"]> = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);

const legacyApprovalMethods: ReadonlySet<ServerRequest["method"]> = new Set([
  "applyPatchApproval",
  "execCommandApproval",
]);

type ApprovalDecision = CommandExecutionApprovalDecision | FileChangeApprovalDecision;

interface TurnWait {
  promise: Promise<Turn>;
  /** Narrow completion matching to a specific turn id once known. */
  adoptTurnId: (turnId: string) => void;
  /** Cancel the wait without waiting for its own timeout. */
  cancel: () => void;
}

export class CodexClient {
  private transport: CodexTransport | null = null;
  private transportFailed = false;
  private nextId = 1;
  private readonly pending = new Map<RequestId, PendingEntry>();
  private readonly listeners = new Set<(notification: ServerNotification) => void>();
  private readonly abortWaiters = new Set<(error: CodexClientError) => void>();
  private closed = false;
  private closePromise: Promise<void> | null = null;

  private readonly command: string[];
  private readonly endpoint?: string;
  private readonly clientInfo: { name: string; title?: string; version: string };
  private requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly overloadRetries: number;
  private readonly overloadBaseDelayMs: number;
  private readonly openTimeoutMs: number;
  private readonly onNotificationOption?: (notification: ServerNotification) => void;
  private readonly handleServerRequest?: (request: ServerRequest) => unknown | Promise<unknown>;
  private readonly onFramingError?: (line: string, error: unknown) => void;

  constructor(options: CodexClientOptions = {}) {
    this.command = options.command ?? ["codex", "app-server"];
    this.endpoint = options.endpoint;
    this.clientInfo = options.clientInfo ?? { name: "codex-leash", version: "0.0.0" };
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? Math.max(options.requestTimeoutMs ?? 0, 30_000);
    this.overloadRetries = options.overloadRetries ?? 3;
    this.overloadBaseDelayMs = options.overloadBaseDelayMs ?? 50;
    this.openTimeoutMs = options.openTimeoutMs ?? 10_000;
    this.onNotificationOption = options.onNotification;
    this.handleServerRequest = options.handleServerRequest;
    this.onFramingError = options.onFramingError;
    if (this.onNotificationOption) this.listeners.add(this.onNotificationOption);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  /** The active transport, for embedders that need transport-level access. */
  get activeTransport(): CodexTransport | null {
    return this.transport;
  }

  /** True once the transport died, failed, or the client closed. */
  get dead(): boolean {
    return this.transportFailed || this.closed;
  }

  onNotification(listener: (notification: ServerNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.closed) throw new CodexClientError("client already closed");
    if (this.transport) throw new CodexClientError("client already started");
    const endpoint = resolveEndpoint(this.endpoint);
    const transport: CodexTransport =
      endpoint.kind === "stdio"
        ? new StdioChildTransport(this.command)
        : new WebSocketTransport(endpoint.url, this.openTimeoutMs);
    this.transport = transport;
    try {
      await transport.attach({
        onLine: (line) => this.dispatchLine(line),
        onFail: (error) => {
          this.transportFailed = true;
          this.failAllWaits(error);
        },
      });
    } catch (error) {
      // A failed start must not leave a half-attached transport behind:
      // close it and reset so a retry starts clean.
      this.transport = null;
      await transport.close().catch(() => {});
      throw error;
    }
  }

  async initialize(): Promise<InitializeResponse> {
    const params: InitializeParams = {
      clientInfo: {
        name: this.clientInfo.name,
        title: this.clientInfo.title ?? null,
        version: this.clientInfo.version,
      },
      capabilities: null,
    };
    const savedTimeout = this.requestTimeoutMs;
    this.requestTimeoutMs = this.handshakeTimeoutMs;
    try {
      const response = await this.request<InitializeParams, InitializeResponse>("initialize", params);
      this.notify("initialized");
      return response;
    } finally {
      this.requestTimeoutMs = savedTimeout;
    }
  }

  notify(method: ClientNotification["method"]): void {
    const frame: ClientNotification = { method };
    this.write(frame);
  }

  async request<P, R>(method: ClientRequest["method"], params: P): Promise<R> {
    let attempt = 0;
    for (;;) {
      try {
        return await this.sendOnce<P, R>(method, params);
      } catch (error) {
        const retryable =
          error instanceof CodexClientError && error.code === OVERLOADED_ERROR_CODE;
        if (!retryable || attempt >= this.overloadRetries) throw error;
        const delay =
          this.overloadBaseDelayMs * 2 ** attempt + Math.random() * this.overloadBaseDelayMs;
        await new Promise((resolve) => setTimeout(resolve, delay));
        attempt += 1;
      }
    }
  }

  async sendTurn(
    params: TurnStartParams,
    options: { timeoutMs?: number } = {},
  ): Promise<Turn> {
    // Subscribe for turn/completed BEFORE sending turn/start: the server may
    // emit the completion notification in the same output batch as the
    // turn/start response, so subscribing after the request resolves would
    // race and miss it.
    const completion = this.waitForTurnCompletion(params.threadId, options.timeoutMs ?? 300_000);
    try {
      const start = await this.request<TurnStartParams, TurnStartResponse>("turn/start", params);
      completion.adoptTurnId(start.turn.id);
    } catch (error) {
      // The turn never started — cancel the completion wait immediately
      // instead of blocking on it until its own timeout.
      completion.cancel();
      throw error;
    }
    return await completion.promise;
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.teardown();
    return this.closePromise;
  }

  private async teardown(): Promise<void> {
    this.closed = true;
    this.failAllWaits(new CodexClientError("codex-leash client closed"));
    await this.transport?.close();
  }

  private waitForTurnCompletion(threadId: string, timeoutMs: number): TurnWait {
    let cleanup: () => void = () => {};
    let settled = false;
    let expectedTurnId: string | null = null;
    const waiters = this.abortWaiters;
    const promise = new Promise<Turn>((resolve, reject) => {
      const unsubscribe = this.onNotification((notification) => {
        if (notification.method !== "turn/completed") return;
        // Validate the frame shape before use — a malformed notification
        // must surface observably, not crash the host process.
        const params = notification.params as TurnCompletedNotification | undefined;
        if (
          typeof params !== "object" ||
          params === null ||
          typeof params.threadId !== "string" ||
          typeof params.turn !== "object" ||
          params.turn === null ||
          typeof params.turn.status !== "string"
        ) {
          this.onFramingError?.(
            JSON.stringify(notification).slice(0, 200),
            new CodexClientError("malformed turn/completed notification"),
          );
          return;
        }
        if (params.threadId !== threadId) return;
        if (expectedTurnId !== null && params.turn.id !== expectedTurnId) return;
        cleanup();
        settled = true;
        if (params.turn.status === "completed") resolve(params.turn);
        else {
          reject(
            new CodexClientError(
              `turn ${params.turn.status}: ${formatTurnError(params.turn.error)}`,
            ),
          );
        }
      });
      const timer = setTimeout(() => {
        cleanup();
        settled = true;
        reject(new CodexClientError(`turn/completed not received within ${timeoutMs}ms`));
      }, timeoutMs);
      const abort = (error: CodexClientError) => {
        cleanup();
        settled = true;
        reject(error);
      };
      waiters.add(abort);
      cleanup = () => {
        unsubscribe();
        clearTimeout(timer);
        waiters.delete(abort);
      };
    });
    return {
      promise,
      adoptTurnId: (turnId: string) => {
        expectedTurnId = turnId;
      },
      cancel: () => {
        // Always silence the completion promise: when close() already
        // aborted it, the rejection has no other observer in this path.
        promise.catch(() => {});
        if (settled) return;
        cleanup();
        settled = true;
      },
    };
  }

  private sendOnce<P, R>(method: ClientRequest["method"], params: P): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      if (this.closed) {
        reject(new CodexClientError("codex-leash client closed"));
        return;
      }
      const id: RequestId = this.nextId++;
      const entry: PendingEntry = {
        method,
        timer: setTimeout(() => {
          this.pending.delete(id);
          reject(
            new CodexClientError(
              `request ${method} timed out after ${this.requestTimeoutMs}ms`,
            ),
          );
        }, this.requestTimeoutMs),
        resolve: (value) => resolve(value as R),
        reject: (error) => {
          this.pending.delete(id);
          reject(error);
        },
      };
      this.pending.set(id, entry);
      this.write({ method, id, params });
    });
  }

  private write(frame: unknown): void {
    const transport = this.transport;
    if (!transport || this.dead) {
      this.failAllWaits(new CodexClientError("app-server transport is not writable"));
      return;
    }
    transport.write(JSON.stringify(frame));
  }

  private dispatchLine(line: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch (error) {
      this.onFramingError?.(line, error);
      return;
    }
    if (!isRecord(frame)) return;
    if (typeof frame.method === "string") {
      if (frame.id !== undefined) {
        this.respondToServerRequest(frame as unknown as ServerRequest);
      } else {
        const notification = frame as unknown as ServerNotification;
        for (const listener of [...this.listeners]) {
          try {
            listener(notification);
          } catch (error) {
            // One throwing listener must not starve the rest or escape.
            process.stderr.write(
              `[codex-leash] notification listener error: ${String(error)}\n`,
            );
          }
        }
      }
      return;
    }
    if (frame.id !== undefined && ("result" in frame || "error" in frame)) {
      const id = frame.id as RequestId;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      const error = isRecord(frame.error) ? frame.error : undefined;
      if (error !== undefined) {
        entry.reject(
          new CodexClientError(
            `request ${entry.method} failed: ${String(error.message)}`,
            typeof error.code === "number" || typeof error.code === "string"
              ? error.code
              : undefined,
          ),
        );
      } else {
        entry.resolve(frame.result);
      }
    }
  }

  private respondToServerRequest(request: ServerRequest): void {
    void (async () => {
      let response: { id: RequestId; result?: unknown } | { id: RequestId; error: unknown };
      try {
        if (this.handleServerRequest) {
          // JSON-RPC requires exactly one of result/error; a handler that
          // returns undefined still gets a valid result:null frame.
          const result = await this.handleServerRequest(request);
          response = { id: request.id, result: result === undefined ? null : result };
        } else if (approvalMethods.has(request.method)) {
          const decision: ApprovalDecision = "decline";
          response = { id: request.id, result: { decision } };
        } else if (legacyApprovalMethods.has(request.method)) {
          response = {
            id: request.id,
            result: {
              decision: { denied: { rejection: "codex-leash: default decline (M4 policy pending)" } },
            },
          };
        } else {
          response = {
            id: request.id,
            error: {
              code: -32601,
              message: `codex-leash: no handler for server request ${request.method}`,
            },
          };
        }
      } catch (error) {
        response = { id: request.id, error: { code: -32000, message: String(error) } };
      }
      this.write(response);
    })();
  }

  /** Fail every pending request and in-flight turn wait with the same cause. */
  private failAllWaits(error: CodexClientError): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    const aborts = [...this.abortWaiters];
    this.abortWaiters.clear();
    for (const reject of aborts) reject(error);
  }
}

const MAX_ERROR_DETAIL_CHARS = 240;

/**
 * Format a failed or interrupted turn error concisely so multi-kilobyte
 * additionalDetails or null JSON fields never bloat the MCP error surface.
 */
function formatTurnError(error: TurnError | null | undefined): string {
  if (!error || typeof error !== "object") return "no error detail";
  const parts: string[] = [];
  if (typeof error.message === "string" && error.message.trim().length > 0) {
    parts.push(error.message.trim());
  }
  if (error.codexErrorInfo !== null && error.codexErrorInfo !== undefined) {
    const info =
      typeof error.codexErrorInfo === "string"
        ? error.codexErrorInfo
        : JSON.stringify(error.codexErrorInfo);
    if (info.length > 0) parts.push(`[${info}]`);
  }
  if (typeof error.additionalDetails === "string" && error.additionalDetails.trim().length > 0) {
    const trimmed = error.additionalDetails.trim();
    parts.push(
      trimmed.length > MAX_ERROR_DETAIL_CHARS
        ? `${trimmed.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
        : trimmed,
    );
  }
  return parts.length > 0 ? parts.join(" — ") : "no error detail";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

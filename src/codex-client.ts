import { spawn, type ChildProcess } from "node:child_process";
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
  TurnStartParams,
  TurnStartResponse,
} from "./generated/v2/index.js";

const OVERLOADED_ERROR_CODE = -32001;

export interface CodexClientOptions {
  /** Command used to launch the app-server child process. */
  command?: string[];
  clientInfo?: { name: string; title?: string; version: string };
  /** Per-request timeout in milliseconds. */
  requestTimeoutMs?: number;
  /** Timeout for the initialize handshake (child cold starts can be slow). */
  handshakeTimeoutMs?: number;
  /** Retries for server error -32001 (Server overloaded; retry later.). */
  overloadRetries?: number;
  /** Base delay for the exponential backoff between overload retries. */
  overloadBaseDelayMs?: number;
  /** Called for every server notification. */
  onNotification?: (notification: ServerNotification) => void;
  /**
   * Custom handler for server-to-client requests. Return the JSON-RPC result.
   * When omitted, approvals are declined and unknown requests get -32601.
   */
  handleServerRequest?: (request: ServerRequest) => unknown | Promise<unknown>;
  /** Called when a stdout line fails to parse as JSON-RPC (stdout purity observability). */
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
  private child: ChildProcess | null = null;
  private childDead = false;
  private nextId = 1;
  private readonly pending = new Map<RequestId, PendingEntry>();
  private readonly listeners = new Set<(notification: ServerNotification) => void>();
  private readonly abortWaiters = new Set<(error: CodexClientError) => void>();
  private closed = false;
  private closePromise: Promise<void> | null = null;

  private readonly command: string[];
  private readonly clientInfo: { name: string; title?: string; version: string };
  private requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly overloadRetries: number;
  private readonly overloadBaseDelayMs: number;
  private readonly onNotificationOption?: (notification: ServerNotification) => void;
  private readonly handleServerRequest?: (request: ServerRequest) => unknown | Promise<unknown>;
  private readonly onFramingError?: (line: string, error: unknown) => void;

  constructor(options: CodexClientOptions = {}) {
    this.command = options.command ?? ["codex", "app-server"];
    this.clientInfo = options.clientInfo ?? { name: "codex-leash", version: "0.0.0" };
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? Math.max(options.requestTimeoutMs ?? 0, 30_000);
    this.overloadRetries = options.overloadRetries ?? 3;
    this.overloadBaseDelayMs = options.overloadBaseDelayMs ?? 50;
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

  /** True once the child process died, exited, or the client closed. */
  get dead(): boolean {
    return this.childDead || this.closed;
  }

  onNotification(listener: (notification: ServerNotification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.closed) throw new CodexClientError("client already closed");
    if (this.child) throw new CodexClientError("client already started");
    const child = spawn(this.command[0], this.command.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.on("error", (error) => {
      this.childDead = true;
      this.failAllWaits(
        new CodexClientError(`app-server process error: ${error.message}`),
      );
    });
    child.on("exit", (code, signal) => {
      this.childDead = true;
      this.failAllWaits(
        new CodexClientError(`app-server exited unexpectedly (code=${code} signal=${signal})`),
      );
    });
    // EPIPE from writing to a dead child must be a handled event, not an
    // uncaught exception that kills the host process.
    child.stdin?.on("error", (error) => {
      this.childDead = true;
      this.failAllWaits(
        new CodexClientError(`app-server stdin error: ${error.message}`),
      );
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[app-server] ${chunk}`);
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line: string) => this.dispatchLine(line));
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

    const child = this.child;
    if (child && !this.childDead) {
      this.childDead = true;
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
          const detail = params.turn.error ? JSON.stringify(params.turn.error) : "no error detail";
          reject(new CodexClientError(`turn ${params.turn.status}: ${detail}`));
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
    const child = this.child;
    if (!child?.stdin?.writable) {
      this.failAllWaits(new CodexClientError("app-server stdin is not writable"));
      return;
    }
    child.stdin.write(`${JSON.stringify(frame)}\n`);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

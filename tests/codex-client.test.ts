import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexClient, CodexClientError } from "../src/codex-client.js";
import type { ScriptStep } from "./fixtures/fake-app-server.js";

const FAKE = join(import.meta.dir, "fixtures/fake-app-server.ts");

type TurnStatusValue = "completed" | "interrupted" | "failed" | "inProgress";
function makeTurn(id: string, status: TurnStatusValue, error?: { message: string }) {
  return {
    id,
    rootTurnId: null,
    items: [],
    itemsView: "notLoaded" as const,
    status,
    error: error
      ? { message: error.message, codexErrorInfo: null, additionalDetails: null, misalignment: null }
      : null,
    startedAt: 0,
    completedAt: null,
    durationMs: null,
  };
}

interface FakeDump {
  frames: Array<Record<string, unknown>>;
  serverRequestResponses: Array<{ id: unknown; result?: unknown; error?: unknown }>;
}

interface FakeSession {
  client: CodexClient;
  dumpPath: string;
  /** Read the fake server's recorded wire traffic. */
  readDump(): Promise<FakeDump>;
}

async function startFake(
  script: ScriptStep[],
  options: {
    requestTimeoutMs?: number;
    overloadBaseDelayMs?: number;
    handleServerRequest?: (request: import("../src/generated/index.js").ServerRequest) => unknown | Promise<unknown>;
  } = {},
): Promise<FakeSession> {
  const dir = await mkdtemp(join(tmpdir(), "codex-leash-fake-"));
  const dumpPath = join(dir, "dump.json");
  const command = ["bun", FAKE, JSON.stringify(script), dumpPath];
  const client = new CodexClient({
    command,
    // Pin the transport: an exported CODEX_ENDPOINT in the environment must
    // not silently reroute the stdio fixtures to a remote endpoint.
    endpoint: "stdio",
    requestTimeoutMs: options.requestTimeoutMs ?? 2_000,
    overloadBaseDelayMs: options.overloadBaseDelayMs ?? 1,
    handleServerRequest: options.handleServerRequest,
  });
  await client.start();
  return {
    client,
    dumpPath,
    readDump: async () => JSON.parse(await readFile(dumpPath, "utf8")) as FakeDump,
  };
}

describe("codex-client handshake and dispatch", () => {
  const sessions: FakeSession[] = [];
  afterEach(async () => {
    for (const session of sessions.splice(0)) {
      await session.client.close();
      await rm(dirnameOf(session.dumpPath), { recursive: true, force: true }).catch(() => {});
    }
  });

  test("initialize sends initialize then the id-less initialized notification", async () => {
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
    ]);
    sessions.push(session);
    const response = await session.client.initialize();
    expect(response.userAgent).toBe("fake");
    await session.client.close();
    const dump = await session.readDump();
    const methods = dump.frames.map((frame) => frame.method).filter(Boolean);
    expect(methods[0]).toBe("initialize");
    expect(methods[1]).toBe("initialized");
    const initializedFrame = dump.frames.find((frame) => frame.method === "initialized");
    expect(initializedFrame?.id).toBeUndefined();
  });

  test("requests carry auto-incrementing ids and resolve results", async () => {
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "model/list", result: { models: [] } },
    ]);
    sessions.push(session);
    await session.client.initialize();
    const models = await session.client.request("model/list", {});
    expect(models).toEqual({ models: [] });
    await session.client.close();
    const dump = await session.readDump();
    const ids = dump.frames.map((frame) => frame.id).filter((id) => id !== undefined);
    expect(ids).toEqual([1, 2]);
  });

  test("-32001 overload retries with backoff and eventually succeeds", async () => {
    const session = await startFake(
      [
        { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
        { kind: "overload", method: "model/list", times: 2 },
        { kind: "respond", method: "model/list", result: { models: [{ id: "gpt" }] } },
      ],
      { overloadBaseDelayMs: 1 },
    );
    sessions.push(session);
    await session.client.initialize();
    const models = (await session.client.request("model/list", {})) as { models: Array<{ id: string }> };
    expect(models.models[0]?.id).toBe("gpt");
    await session.client.close();
    const dump = await session.readDump();
    const listFrames = dump.frames.filter((frame) => frame.method === "model/list");
    expect(listFrames.length).toBe(3);
  });

  test("overload beyond the retry budget rejects with the server error", async () => {
    const session = await startFake(
      [
        { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
        { kind: "overload", method: "model/list", times: 99 },
      ],
      { overloadBaseDelayMs: 1 },
    );
    sessions.push(session);
    await session.client.initialize();
    let caught: unknown;
    try {
      await session.client.request("model/list", {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodexClientError);
    expect((caught as CodexClientError).code).toBe(-32001);
  });

  test("turn/completed resolves sendTurn with the final turn", async () => {
    const threadId = "thread-1";
    const turnId = "turn-1";
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn(turnId, "inProgress") } },
      { kind: "notify", after: "turn/start", frame: { method: "turn/completed", params: { threadId, turn: makeTurn(turnId, "completed") } } },
    ]);
    sessions.push(session);
    await session.client.initialize();
    const turn = await session.client.sendTurn({
      threadId,
      input: [{ type: "text", text: "hello", text_elements: [] }],
    });
    expect(turn.status).toBe("completed");
  });

  test("turn/completed failed rejects sendTurn and leaves no dangling pending", async () => {
    const threadId = "thread-1";
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      { kind: "notify", after: "turn/start", frame: { method: "turn/completed", params: { threadId, turn: makeTurn("turn-1", "failed", { message: "boom" }) } } },
    ]);
    sessions.push(session);
    await session.client.initialize();
    let caught: unknown;
    try {
      await session.client.sendTurn({ threadId, input: [{ type: "text", text: "x", text_elements: [] }] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodexClientError);
    expect(String((caught as Error).message)).toContain("failed");
    expect(session.client.pendingCount).toBe(0);
  });

  test("turn/completed interrupted rejects sendTurn", async () => {
    const threadId = "thread-1";
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      { kind: "notify", after: "turn/start", frame: { method: "turn/completed", params: { threadId, turn: makeTurn("turn-1", "interrupted") } } },
    ]);
    sessions.push(session);
    await session.client.initialize();
    let caught: unknown;
    try {
      await session.client.sendTurn({ threadId, input: [{ type: "text", text: "x", text_elements: [] }] });
    } catch (error) {
      caught = error;
    }
    expect(String((caught as Error).message)).toContain("interrupted");
  });

  test("server approval requests get an automatic decline within a bounded latency", async () => {
    const started = Date.now();
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "serverRequest", after: "initialize", frame: { method: "item/commandExecution/requestApproval", id: 900, params: { kind: "command", threadId: "t", turnId: "u", itemId: "i", startedAtMs: 0, environmentId: null } } },
    ]);
    sessions.push(session);
    await session.client.initialize();
    // Give the client a moment to answer the reverse request, then close so
    // the fake server flushes its dump (it writes on stdin end / SIGTERM).
    await new Promise((resolve) => setTimeout(resolve, 300));
    await session.client.close();
    const dump = await session.readDump();
    const response = dump.serverRequestResponses.find((entry) => entry.id === 900);
    expect(response).toBeDefined();
    expect((response?.result as { decision: string }).decision).toBe("decline");
    // The decline must have been sent promptly, not at close time.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("custom handleServerRequest results are echoed back", async () => {
    const session = await startFake(
      [
        { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
        { kind: "serverRequest", after: "initialize", frame: { method: "item/fileChange/requestApproval", id: 901, params: { threadId: "t", turnId: "u", itemId: "i", startedAtMs: 0 } } },
      ],
      {
        handleServerRequest: (request) =>
          request.method === "item/fileChange/requestApproval"
            ? { decision: "accept" }
            : { decision: "decline" },
      },
    );
    sessions.push(session);
    await session.client.initialize();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await session.client.close();
    const dump = await session.readDump();
    const response = dump.serverRequestResponses.find((entry) => entry.id === 901);
    expect((response?.result as { decision: string }).decision).toBe("accept");
  });

  test("request timeout rejects and clears the pending entry", async () => {
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      // No scripted response for model/list — it must time out.
    ]);
    sessions.push(session);
    await session.client.initialize();
    // Shrink the per-request timeout only after the handshake, so the slow
    // bun cold start of the fake server does not eat into the budget.
    (session.client as unknown as { requestTimeoutMs: number }).requestTimeoutMs = 100;
    let caught: unknown;
    try {
      await session.client.request("model/list", {});
    } catch (error) {
      caught = error;
    }
    expect(String((caught as Error).message)).toContain("timed out");
    expect(session.client.pendingCount).toBe(0);
  });

  test("close cancels in-flight turns with an observable error", async () => {
    const threadId = "thread-1";
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      // No turn/completed — the turn hangs until close cancels it.
    ]);
    sessions.push(session);
    await session.client.initialize();
    const pending = session.client.sendTurn({
      threadId,
      input: [{ type: "text", text: "x", text_elements: [] }],
    });
    // Attach the catch before close() so the cancellation rejection is
    // always observed (an unobserved rejection would fail the test run).
    let caught: unknown;
    const observed = pending.catch((error: unknown) => {
      caught = error;
    });
    await session.client.close();
    await observed;
    expect(caught).toBeInstanceOf(CodexClientError);
    expect(String((caught as Error).message)).toMatch(/closed|exited/);
  });

  test("a failed turn/start propagates immediately, not after the completion timeout", async () => {
    const threadId = "thread-1";
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "turn/start", result: null },
    ]);
    sessions.push(session);
    await session.client.initialize();
    const started = Date.now();
    let caught: unknown;
    try {
      await session.client.sendTurn(
        { threadId, input: [{ type: "text", text: "x", text_elements: [] }] },
        { timeoutMs: 60_000 },
      );
    } catch (error) {
      caught = error;
    }
    // The fake answers turn/start with result:null, which fails the response
    // shape (turn missing) — either way it must reject fast, not hang.
    expect(caught).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("child process exit aborts in-flight turns with the exit cause", async () => {
    const threadId = "thread-1";
    const session = await startFake([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      // No turn/completed; the fake will be killed mid-turn below.
    ]);
    sessions.push(session);
    await session.client.initialize();
    const pending = session.client.sendTurn({
      threadId,
      input: [{ type: "text", text: "x", text_elements: [] }],
    });
    let caught: unknown;
    const observed = pending.catch((error: unknown) => {
      caught = error;
    });
    // Kill the fake server out from under the client.
    (
      session.client as unknown as {
        activeTransport: { child: { kill: (signal?: string) => void } | null };
      }
    ).activeTransport.child?.kill("SIGKILL");
    await observed;
    expect(caught).toBeInstanceOf(CodexClientError);
    expect(String((caught as Error).message)).toContain("exited");
  });

  test("malformed turn/completed frames surface via onFramingError, not a crash", async () => {
    const threadId = "thread-1";
    const framingErrors: string[] = [];
    const dir = await mkdtemp(join(tmpdir(), "codex-leash-fake-"));
    const dumpPath = join(dir, "dump.json");
    const script: ScriptStep[] = [
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      {
        kind: "notify",
        after: "turn/start",
        // One trigger releases both frames: malformed first, then a valid one.
        frames: [
          { method: "turn/completed" } as unknown as import("../src/generated/index.js").ServerNotification,
          {
            method: "turn/completed",
            params: { threadId, turn: makeTurn("turn-1", "completed") },
          },
        ],
      },
    ];
    const client = new CodexClient({
      command: ["bun", FAKE, JSON.stringify(script), dumpPath],
      // Pin the transport against an exported CODEX_ENDPOINT.
      endpoint: "stdio",
      requestTimeoutMs: 2_000,
      onFramingError: (line) => framingErrors.push(line),
    });
    await client.start();
    await client.initialize();
    const turn = await client.sendTurn({
      threadId,
      input: [{ type: "text", text: "x", text_elements: [] }],
    });
    expect(turn.status).toBe("completed");
    expect(framingErrors.length).toBe(1);
    await client.close();
    await rm(dirnameOf(dumpPath), { recursive: true, force: true }).catch(() => {});
  });

  test("handleServerRequest returning undefined still answers with a valid frame", async () => {
    const session = await startFake(
      [
        { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
        { kind: "serverRequest", after: "initialize", frame: { method: "item/fileChange/requestApproval", id: 902, params: { threadId: "t", turnId: "u", itemId: "i", startedAtMs: 0 } } },
      ],
      {
        handleServerRequest: () => undefined,
      },
    );
    sessions.push(session);
    await session.client.initialize();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await session.client.close();
    const dump = await session.readDump();
    const response = dump.serverRequestResponses.find((entry) => entry.id === 902);
    // JSON-RPC requires exactly one of result/error; undefined must coerce
    // to a present result (null), not an absent field.
    expect(response).toBeDefined();
    expect("result" in (response ?? {})).toBe(true);
  });
});

function dirnameOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "." : path.slice(0, index);
}

// Keep spawn referenced for potential direct-child probes.
void spawn;

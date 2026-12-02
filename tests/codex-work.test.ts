import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createServer } from "../src/index.js";
import { CodexClient } from "../src/codex-client.js";
import type { ScriptStep } from "./fixtures/fake-app-server.js";
import type { ServerNotification } from "../src/generated/index.js";

const FAKE = join(import.meta.dir, "fixtures/fake-app-server.ts");

type TurnStatusValue = "completed" | "interrupted" | "failed" | "inProgress";
function makeTurn(id: string, status: TurnStatusValue) {
  return {
    id,
    rootTurnId: null,
    items: [],
    itemsView: "notLoaded" as const,
    status,
    error: null,
    startedAt: 0,
    completedAt: null,
    durationMs: null,
  };
}

const AGENT_DONE = {
  type: "agentMessage",
  id: "m1",
  text: "Refactored the auth module and added tests.",
  phase: "final_answer",
};
// Literals from the generated unions: PatchApplyStatus "completed",
// PatchChangeKind tagged shape { type: "update", move_path }.
const FILE_CHANGE = {
  type: "fileChange",
  id: "f1",
  status: "completed",
  changes: [{ path: "src/auth.ts", kind: { type: "update", move_path: null }, diff: "@@" }],
};
// A declined patch never touched the disk and must not appear in changed_files.
const DECLINED_CHANGE = {
  type: "fileChange",
  id: "f2",
  status: "declined",
  changes: [{ path: "src/never-touched.ts", kind: { type: "update", move_path: null }, diff: "@@" }],
};

interface ApprovalNote {
  method: string;
  reason: string;
}

interface WorkPayload {
  thread_id: string;
  reused: boolean;
  summary: string;
  changed_files: string[];
  declined_approvals?: ApprovalNote[];
}

interface WorkSession {
  server: McpServer;
  client: Client;
  createdClients: CodexClient[];
  /** The workspace the scripted approvals resolve against. */
  workCwd: string;
  readDump: () => Promise<{
    frames: Array<Record<string, unknown>>;
    serverRequestResponses: Array<{ id: unknown; result?: unknown; error?: unknown }>;
  }>;
  callWork: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
  callReset: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
  storePath: string;
  dir: string;
}

function payloadOf(result: { content: Array<{ type: string; text: string }> }): WorkPayload {
  return JSON.parse(result.content[0]?.text ?? "{}") as WorkPayload;
}

async function startWorkSession(
  script: ScriptStep[],
  workCwd?: string,
): Promise<WorkSession> {
  const dir = await mkdtemp(join(tmpdir(), "codex-leash-work-"));
  const dumpPath = join(dir, "dump.json");
  const storePath = join(dir, "threads.json");
  const createdClients: CodexClient[] = [];
  const server = createServer({
    storePath,
    createClient: (clientOptions) => {
      const created = new CodexClient({
        ...clientOptions,
        command: ["bun", FAKE, JSON.stringify(script), dumpPath],
        // Pin the transport against an exported CODEX_ENDPOINT.
        endpoint: "stdio",
        requestTimeoutMs: 2_000,
        handshakeTimeoutMs: 10_000,
        overloadBaseDelayMs: 1,
      });
      createdClients.push(created);
      return created;
    },
  });
  const client = new Client({ name: "m3-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    createdClients,
    workCwd: workCwd ?? dir,
    readDump: async () =>
      JSON.parse(await readFile(dumpPath, "utf8")) as {
        frames: Array<Record<string, unknown>>;
        serverRequestResponses: Array<{ id: unknown; result?: unknown; error?: unknown }>;
      },
    callWork: (args) => client.callTool({ name: "codex_work", arguments: args }) as never,
    callReset: (args) => client.callTool({ name: "codex_reset", arguments: args }) as never,
    storePath,
    dir,
  };
}

/** Script that answers one full codex_work round trip per entry set. */
function workScript(times: number, threadIds: string[]): ScriptStep[] {
  const steps: ScriptStep[] = [
    { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
  ];
  for (let i = 0; i < times; i++) {
    steps.push({ kind: "respond", method: "thread/start", result: { thread: { id: threadIds[i] ?? `thread-${i + 1}` } } });
    steps.push({ kind: "respond", method: "thread/resume", result: { thread: { id: threadIds[i] ?? `thread-${i + 1}` } } });
    steps.push({ kind: "respond", method: "turn/start", result: { turn: makeTurn(`turn-${i + 1}`, "inProgress") } });
    steps.push({
      kind: "notify",
      after: "turn/start",
      frame: {
        method: "turn/completed",
        params: {
          threadId: threadIds[i] ?? `thread-${i + 1}`,
          turn: {
            ...makeTurn(`turn-${i + 1}`, "completed"),
            items: [AGENT_DONE, FILE_CHANGE, DECLINED_CHANGE],
          },
        },
      } as unknown as ServerNotification,
    });
  }
  return steps;
}

describe("codex_work end to end", () => {
  const sessions: Array<{ server: McpServer; client: Client; dir: string }> = [];
  afterEach(async () => {
    for (const session of sessions.splice(0)) {
      await session.client.close();
      await session.server.close();
      await rm(session.dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("second call with the same key resumes the thread (acceptance item 2)", async () => {
    const session = await startWorkSession(workScript(2, ["thread-1", "thread-1"]));
    sessions.push(session);
    const args = { cwd: session.dir, feature_tag: "auth", prompt: "Refactor the auth module." };

    const first = payloadOf(await session.callWork(args));
    expect(first.thread_id).toBe("thread-1");
    expect(first.reused).toBe(false);
    expect(first.summary).toContain("Refactored the auth module");
    expect(first.changed_files).toEqual(["src/auth.ts"]);

    const second = payloadOf(await session.callWork(args));
    expect(second.thread_id).toBe("thread-1");
    expect(second.reused).toBe(true);

    const dump = await session.readDump();
    const methods = dump.frames.map((frame) => frame.method).filter(Boolean);
    expect(methods).toEqual([
      "initialize",
      "initialized",
      "thread/start",
      "turn/start",
      "thread/resume",
      "turn/start",
    ]);
  });

  test("a failed thread/resume falls back to a fresh thread", async () => {
    const script: ScriptStep[] = [
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "thread/start", result: { thread: { id: "thread-1" } } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      { kind: "notify", after: "turn/start", frame: { method: "turn/completed", params: { threadId: "thread-1", turn: { ...makeTurn("turn-1", "completed"), items: [AGENT_DONE] } } } as unknown as ServerNotification },
      { kind: "fail", method: "thread/resume", code: -32000, message: "thread not found" },
      { kind: "respond", method: "thread/start", result: { thread: { id: "thread-2" } } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-2", "inProgress") } },
      { kind: "notify", after: "turn/start", frame: { method: "turn/completed", params: { threadId: "thread-2", turn: { ...makeTurn("turn-2", "completed"), items: [AGENT_DONE] } } } as unknown as ServerNotification },
    ];
    const session = await startWorkSession(script);
    sessions.push(session);
    const args = { cwd: session.dir, feature_tag: "auth", prompt: "Fix the bug." };

    const first = payloadOf(await session.callWork(args));
    expect(first.reused).toBe(false);

    const second = payloadOf(await session.callWork(args));
    expect(second.reused).toBe(false);
    expect(second.thread_id).toBe("thread-2");

    const dump = await session.readDump();
    const methods = dump.frames.map((frame) => frame.method).filter(Boolean);
    expect(methods.slice(0, 6)).toEqual([
      "initialize",
      "initialized",
      "thread/start",
      "turn/start",
      "thread/resume",
      "thread/start",
    ]);
    // The store now maps the key to the replacement thread.
    const storeRaw = JSON.parse(await readFile(session.storePath, "utf8")) as Record<string, { threadId: string }>;
    expect(storeRaw[`${session.dir}::auth`]?.threadId).toBe("thread-2");
  });

  test("turn/start carries the caller's effort, defaulting to medium", async () => {
    const session = await startWorkSession(workScript(2, ["thread-1", "thread-1"]));
    sessions.push(session);
    await session.callWork({ cwd: session.dir, feature_tag: "auth", prompt: "Do the thing." });
    await session.callWork({ cwd: session.dir, feature_tag: "auth", prompt: "Do it harder.", effort: "high" });

    const dump = await session.readDump();
    const turns = dump.frames.filter((frame) => frame.method === "turn/start");
    expect((turns[0]?.params as Record<string, unknown>).effort).toBe("medium");
    expect((turns[1]?.params as Record<string, unknown>).effort).toBe("high");
  });

  test("codex_reset drops the mapping so the next work call starts fresh (acceptance item 6)", async () => {
    const session = await startWorkSession(workScript(2, ["thread-1", "thread-2"]));
    sessions.push(session);
    const args = { cwd: session.dir, feature_tag: "auth" };

    const first = payloadOf(await session.callWork({ ...args, prompt: "First task." }));
    expect(first.thread_id).toBe("thread-1");

    const reset = JSON.parse((await session.callReset(args)).content[0]?.text ?? "{}") as { reset: boolean };
    expect(reset.reset).toBe(true);

    // Nothing mapped anymore — resetting again reports false.
    const resetAgain = JSON.parse((await session.callReset(args)).content[0]?.text ?? "{}") as { reset: boolean };
    expect(resetAgain.reset).toBe(false);

    const afterReset = payloadOf(await session.callWork({ ...args, prompt: "Second task." }));
    expect(afterReset.reused).toBe(false);
    expect(afterReset.thread_id).toBe("thread-2");

    const dump = await session.readDump();
    const methods = dump.frames.map((frame) => frame.method).filter(Boolean);
    // No thread/resume after the reset — both work calls opened fresh threads.
    expect(methods.filter((method) => method === "thread/resume").length).toBe(0);
    expect(methods.filter((method) => method === "thread/start").length).toBe(2);

  });

  test("a failed turn/start surfaces as a concise tool error", async () => {
    const script: ScriptStep[] = [
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "thread/start", result: { thread: { id: "thread-1" } } },
      { kind: "fail", method: "turn/start", code: -32000, message: "invalid effort: ultramax" },
    ];
    const session = await startWorkSession(script);
    sessions.push(session);
    const result = await session.callWork({
      cwd: session.dir,
      feature_tag: "auth",
      prompt: "Do the thing.",
      effort: "ultramax",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("invalid effort");
  });

  test("a dead app-server child is recreated on the next call", async () => {
    const session = await startWorkSession(workScript(2, ["thread-1", "thread-2"]));
    sessions.push(session);
    const args = (tag: string) => ({ cwd: session.dir, feature_tag: tag, prompt: "Do the thing." });

    const first = payloadOf(await session.callWork(args("one")));
    expect(first.thread_id).toBe("thread-1");
    expect(session.createdClients.length).toBe(1);

    // Kill the fake child out from under the server.
    (
      session.createdClients[0] as unknown as {
        activeTransport: { child: { kill: (signal: string) => void } | null };
      }
    ).activeTransport.child?.kill("SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The new child replays the script from the top, so its first thread is
    // thread-1 again — what matters is that a fresh client was spawned and
    // the call completed on it.
    const second = payloadOf(await session.callWork(args("two")));
    expect(second.reused).toBe(false);
    expect(second.thread_id).toBeTruthy();
    expect(session.createdClients.length).toBe(2);
  });

  test("concurrent first calls share one app-server boot", async () => {
    const session = await startWorkSession(workScript(2, ["thread-1", "thread-1"]));
    sessions.push(session);
    const [a, b] = await Promise.all([
      session.callWork({ cwd: session.dir, feature_tag: "left", prompt: "Left task." }),
      session.callWork({ cwd: session.dir, feature_tag: "right", prompt: "Right task." }),
    ]);
    expect(a.isError ?? false).toBe(false);
    expect(b.isError ?? false).toBe(false);
    // Single flight: both dispatches rode one spawned child.
    expect(session.createdClients.length).toBe(1);
  });

  test("an in-workspace command approval is accepted and not reported", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "codex-leash-work-cwd-"));
    const session = await startWorkSession([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "thread/start", result: { thread: { id: "thread-1" } } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      { kind: "serverRequest", after: "turn/start", frame: { method: "item/commandExecution/requestApproval", id: 900, params: { kind: "command", threadId: "thread-1", turnId: "turn-1", itemId: "i1", startedAtMs: 0, environmentId: null, command: "bun test", cwd: workDir } } },
      { kind: "notify", after: "serverRequest:900", frame: { method: "turn/completed", params: { threadId: "thread-1", turn: { ...makeTurn("turn-1", "completed"), items: [AGENT_DONE] } } } as unknown as import("../src/generated/index.js").ServerNotification },
    ], workDir);
    sessions.push(session);
    const started = Date.now();
    const payload = payloadOf(await session.callWork({ cwd: session.workCwd, feature_tag: "auth", prompt: "Run the tests." }));
    await session.client.close();
    await session.server.close();

    expect(payload.declined_approvals).toBeUndefined();
    const dump = await session.readDump();
    const response = dump.serverRequestResponses.find((entry) => entry.id === 900);
    expect((response?.result as { decision: string }).decision).toBe("accept");
    // Answered promptly — an unanswered reverse request would hang the turn.
    expect(Date.now() - started).toBeLessThan(10_000);
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  test("a high-risk command approval is declined and reported to the caller", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "codex-leash-work-cwd-"));
    const session = await startWorkSession([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "thread/start", result: { thread: { id: "thread-1" } } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      { kind: "serverRequest", after: "turn/start", frame: { method: "item/commandExecution/requestApproval", id: 901, params: { kind: "command", threadId: "thread-1", turnId: "turn-1", itemId: "i1", startedAtMs: 0, environmentId: null, command: "git push -f origin main", cwd: workDir } } },
      { kind: "notify", after: "serverRequest:901", frame: { method: "turn/completed", params: { threadId: "thread-1", turn: { ...makeTurn("turn-1", "completed"), items: [AGENT_DONE] } } } as unknown as import("../src/generated/index.js").ServerNotification },
    ], workDir);
    sessions.push(session);
    const started = Date.now();
    const payload = payloadOf(
      await session.callWork({ cwd: session.workCwd, feature_tag: "auth", prompt: "Ship it." }),
    );
    await session.client.close();
    await session.server.close();
    // Declines must be answered promptly too — an unanswered reverse
    // request would hang the turn.
    expect(Date.now() - started).toBeLessThan(10_000);

    expect(payload.declined_approvals?.length).toBe(1);
    expect(payload.declined_approvals?.[0]?.reason).toContain("force-pushes");
    const dump = await session.readDump();
    const response = dump.serverRequestResponses.find((entry) => entry.id === 901);
    expect((response?.result as { decision: string }).decision).toBe("decline");
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  test("file change approvals follow the grant root", async () => {
    const baseScript = (grantRoot: string | null): ScriptStep[] => [
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "thread/start", result: { thread: { id: "thread-1" } } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      { kind: "serverRequest", after: "turn/start", frame: { method: "item/fileChange/requestApproval", id: 902, params: { threadId: "thread-1", turnId: "turn-1", itemId: "i2", startedAtMs: 0, grantRoot } } },
      { kind: "notify", after: "serverRequest:902", frame: { method: "turn/completed", params: { threadId: "thread-1", turn: { ...makeTurn("turn-1", "completed"), items: [AGENT_DONE] } } } as unknown as import("../src/generated/index.js").ServerNotification },
    ];

    const insideDir = await mkdtemp(join(tmpdir(), "codex-leash-work-cwd-"));
    const inside = await startWorkSession(baseScript(join(insideDir, "src")), insideDir);
    sessions.push(inside);
    const insideStarted = Date.now();
    const insidePayload = payloadOf(
      await inside.callWork({ cwd: inside.workCwd, feature_tag: "auth", prompt: "Edit files." }),
    );
    await inside.client.close();
    await inside.server.close();
    expect(Date.now() - insideStarted).toBeLessThan(10_000);
    expect(insidePayload.declined_approvals).toBeUndefined();
    const insideDump = await inside.readDump();
    const insideResponse = insideDump.serverRequestResponses.find((entry) => entry.id === 902);
    expect((insideResponse?.result as { decision: string }).decision).toBe("accept");
    await rm(insideDir, { recursive: true, force: true }).catch(() => {});

    const outside = await startWorkSession(baseScript("/etc"));
    sessions.push(outside);
    const outsideStarted = Date.now();
    const outsidePayload = payloadOf(
      await outside.callWork({ cwd: outside.workCwd, feature_tag: "auth", prompt: "Edit files." }),
    );
    await outside.client.close();
    await outside.server.close();
    expect(Date.now() - outsideStarted).toBeLessThan(10_000);
    expect(outsidePayload.declined_approvals?.[0]?.reason).toContain("/etc");
    const outsideDump = await outside.readDump();
    const outsideResponse = outsideDump.serverRequestResponses.find((entry) => entry.id === 902);
    expect((outsideResponse?.result as { decision: string }).decision).toBe("decline");
  });

  test("unknown reverse requests get a JSON-RPC error, not a hang", async () => {
    const session = await startWorkSession([
      { kind: "respond", method: "initialize", result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } },
      { kind: "respond", method: "thread/start", result: { thread: { id: "thread-1" } } },
      { kind: "respond", method: "turn/start", result: { turn: makeTurn("turn-1", "inProgress") } },
      { kind: "serverRequest", after: "turn/start", frame: { method: "item/tool/requestUserInput", id: 903, params: { threadId: "thread-1", turnId: "turn-1", itemId: "i3", prompt: "which one?" } } as unknown as import("../src/generated/index.js").ServerRequest },
      { kind: "notify", after: "serverRequest:903", frame: { method: "turn/completed", params: { threadId: "thread-1", turn: { ...makeTurn("turn-1", "completed"), items: [AGENT_DONE] } } } as unknown as import("../src/generated/index.js").ServerNotification },
    ]);
    sessions.push(session);
    const payload = payloadOf(
      await session.callWork({ cwd: session.dir, feature_tag: "auth", prompt: "Do the thing." }),
    );
    await session.client.close();
    await session.server.close();
    expect(payload.summary).toContain("Refactored");
    const dump = await session.readDump();
    const response = dump.serverRequestResponses.find((entry) => entry.id === 903);
    expect(response?.error).toBeDefined();
  });

  test("allowed_files is formatted into the prompt header", async () => {
    const session = await startWorkSession(workScript(1, ["thread-1"]));
    sessions.push(session);
    await session.callWork({
      cwd: session.dir,
      feature_tag: "auth",
      prompt: "Make the change.",
      allowed_files: ["src/auth.ts", "tests/auth.test.ts"],
    });
    const dump = await session.readDump();
    const turn = dump.frames.find((frame) => frame.method === "turn/start");
    const input = (turn?.params as { input?: Array<{ text?: string }> } | undefined)?.input;
    expect(input?.[0]?.text).toContain("You may only modify the following files");
    expect(input?.[0]?.text).toContain("- src/auth.ts");
    expect(input?.[0]?.text).toContain("- tests/auth.test.ts");
    expect(input?.[0]?.text).toContain("Make the change.");
  });
});

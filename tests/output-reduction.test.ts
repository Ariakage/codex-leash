import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CodexClient } from "../src/codex-client.js";
import type { ServerNotification } from "../src/generated/index.js";
import type { ThreadItem, Turn, TurnError } from "../src/generated/v2/index.js";
import { createServer } from "../src/index.js";
import type { ScriptStep } from "./fixtures/fake-app-server.js";

const FAKE = join(import.meta.dir, "fixtures/fake-app-server.ts");

function makeTurn(
  id: string,
  status: Turn["status"],
  items: Turn["items"] = [],
  options: { itemsView?: Turn["itemsView"]; error?: TurnError | null } = {},
): Turn {
  return {
    id,
    rootTurnId: null,
    items,
    itemsView: options.itemsView ?? (items.length > 0 ? "full" : "notLoaded"),
    status,
    error: options.error ?? null,
    startedAt: 0,
    completedAt: null,
    durationMs: null,
  };
}

interface Session {
  server: McpServer;
  client: Client;
  createdClients: CodexClient[];
  dir: string;
  callWork: (
    prompt?: string,
  ) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
}

async function startSession(script: ScriptStep[]): Promise<Session> {
  const dir = await mkdtemp(join(tmpdir(), "codex-leash-reduce-"));
  const dumpPath = join(dir, "dump.json");
  const storePath = join(dir, "threads.json");
  const createdClients: CodexClient[] = [];
  const server = createServer({
    storePath,
    createClient: (clientOptions) => {
      const created = new CodexClient({
        ...clientOptions,
        command: ["bun", FAKE, JSON.stringify(script), dumpPath],
        endpoint: "stdio",
        requestTimeoutMs: 2_000,
        handshakeTimeoutMs: 10_000,
        overloadBaseDelayMs: 1,
      });
      createdClients.push(created);
      return created;
    },
  });
  const client = new Client({ name: "t6-1-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    server,
    client,
    createdClients,
    dir,
    callWork: (prompt = "Implement feature and run acceptance tests.") =>
      client.callTool({
        name: "codex_work",
        arguments: { cwd: dir, feature_tag: "reduce", prompt },
      }) as never,
  };
}

function baseHandshake(): ScriptStep[] {
  return [
    {
      kind: "respond",
      method: "initialize",
      result: {
        userAgent: "fake",
        codexHome: "/tmp",
        platformFamily: "unix",
        platformOs: "macos",
      },
    },
    { kind: "respond", method: "thread/start", result: { thread: { id: "thread-1" } } },
    {
      kind: "respond",
      method: "turn/start",
      result: { turn: makeTurn("turn-1", "inProgress") },
    },
  ];
}

describe("output reduction (T6.1)", () => {
  const sessions: Session[] = [];

  afterEach(async () => {
    for (const session of sessions.splice(0)) {
      await session.client.close();
      await session.server.close();
      await rm(session.dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test("completed turn keeps only final summary, changed files, and acceptance results without stdout/tool/commentary noise", async () => {
    const commentaryItem: ThreadItem = {
      type: "agentMessage",
      id: "msg-commentary",
      text: "COMMENTARY_NOISE: Inspecting workspace files first.",
      phase: "commentary",
      moderation: null,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    const finalText =
      "Summary: added token cache. Changed: src/feature.ts, tests/feature.test.ts. Acceptance: bun test passed (12/12).";
    const finalItem: ThreadItem = {
      type: "agentMessage",
      id: "msg-final",
      text: finalText,
      phase: "final_answer",
      moderation: null,
      memoryCitation: null,
      delivery: null,
      questions: null,
    };
    const commandItem: ThreadItem = {
      type: "commandExecution",
      id: "cmd-1",
      pluginId: null,
      scriptPath: null,
      command: "bun test",
      cwd: "/tmp/work",
      processId: null,
      source: "agent",
      status: "completed",
      commandActions: [],
      aggregatedOutput: "AGGREGATED_STDOUT_NOISE: verbose runner frame 1..500",
      exitCode: 0,
      durationMs: 42,
    };
    const mcpCallItem: ThreadItem = {
      type: "mcpToolCall",
      id: "mcp-1",
      server: "helper",
      environmentId: null,
      tool: "inspect_ast",
      status: "completed",
      arguments: { secret: "TOOL_ARG_NOISE" },
      appContext: null,
      mcpAppUi: null,
      pluginId: null,
      readOnlyHint: true,
      result: { content: [{ type: "text", text: "TOOL_RESULT_NOISE" }], structuredContent: null, _meta: null },
      error: null,
      durationMs: 12,
    };
    const reasoningItem: ThreadItem = {
      type: "reasoning",
      id: "rsn-1",
      summary: ["REASONING_SUMMARY_NOISE"],
      content: ["REASONING_RAW_NOISE"],
    };
    const completedPatch: ThreadItem = {
      type: "fileChange",
      id: "fc-1",
      status: "completed",
      changes: [
        { path: "src/feature.ts", kind: { type: "update", move_path: null }, diff: "RAW_DIFF_NOISE_1" },
        { path: "tests/feature.test.ts", kind: { type: "add" }, diff: "RAW_DIFF_NOISE_2" },
      ],
    };
    const declinedPatch: ThreadItem = {
      type: "fileChange",
      id: "fc-2",
      status: "declined",
      changes: [
        { path: "src/forbidden.ts", kind: { type: "update", move_path: null }, diff: "DECLINED_DIFF" },
      ],
    };

    const notifications: ServerNotification[] = [
      {
        method: "item/started",
        params: { threadId: "thread-1", turnId: "turn-1", item: commentaryItem, startedAtMs: 1 },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-commentary",
          delta: "COMMENTARY_NOISE: Inspecting workspace files first.",
        },
      },
      {
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item: commentaryItem, completedAtMs: 2 },
      },
      {
        method: "item/commandExecution/outputDelta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "cmd-1",
          delta: "STREAM_STDOUT_NOISE_CHUNK_1\nSTREAM_STDOUT_NOISE_CHUNK_2\n",
        },
      },
      {
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item: commandItem, completedAtMs: 3 },
      },
      {
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item: mcpCallItem, completedAtMs: 4 },
      },
      {
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item: completedPatch, completedAtMs: 5 },
      },
      {
        method: "item/started",
        params: { threadId: "thread-1", turnId: "turn-1", item: finalItem, startedAtMs: 6 },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-final",
          delta: "Summary: added token cache. ",
        },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-final",
          delta: "Changed: src/feature.ts, tests/feature.test.ts. Acceptance: bun test passed (12/12).",
        },
      },
      {
        method: "item/completed",
        params: { threadId: "thread-1", turnId: "turn-1", item: finalItem, completedAtMs: 7 },
      },
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: makeTurn("turn-1", "completed", [
            commentaryItem,
            commandItem,
            mcpCallItem,
            reasoningItem,
            completedPatch,
            declinedPatch,
            finalItem,
          ]),
        },
      },
    ];

    const session = await startSession([
      ...baseHandshake(),
      { kind: "notify", after: "turn/start", frames: notifications },
    ]);
    sessions.push(session);

    const result = await session.callWork();
    expect(result.isError ?? false).toBe(false);

    const rawText = result.content[0]?.text ?? "";
    const payload = JSON.parse(rawText) as {
      thread_id: string;
      reused: boolean;
      summary: string;
      changed_files: string[];
    };

    expect(Object.keys(payload).sort()).toEqual([
      "changed_files",
      "reused",
      "summary",
      "thread_id",
    ]);
    expect(payload.summary).toBe(finalText);
    expect(payload.changed_files).toEqual(["src/feature.ts", "tests/feature.test.ts"]);

    for (const noise of [
      "COMMENTARY_NOISE",
      "STREAM_STDOUT_NOISE",
      "AGGREGATED_STDOUT_NOISE",
      "TOOL_ARG_NOISE",
      "TOOL_RESULT_NOISE",
      "REASONING_SUMMARY_NOISE",
      "REASONING_RAW_NOISE",
      "RAW_DIFF_NOISE",
      "src/forbidden.ts",
    ]) {
      expect(rawText).not.toContain(noise);
    }
    expect(session.createdClients[0]?.listenerCount).toBe(0);
  });

  test("reconstructs streamed final_answer and completed fileChange when turn/completed leaves items unloaded", async () => {
    const notifications: ServerNotification[] = [
      {
        method: "item/commandExecution/outputDelta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "cmd-1",
          delta: "UNLOADED_STDOUT_NOISE\n",
        },
      },
      {
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg-0",
            text: "",
            phase: "commentary",
            moderation: null,
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
          startedAtMs: 1,
        },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-0",
          delta: "UNLOADED_COMMENTARY_NOISE",
        },
      },
      {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "fileChange",
            id: "fc-1",
            status: "completed",
            changes: [{ path: "src/unloaded.ts", kind: { type: "update", move_path: null }, diff: "@@" }],
          },
          completedAtMs: 2,
        },
      },
      {
        method: "item/started",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg-1",
            text: "",
            phase: "final_answer",
            moderation: null,
            memoryCitation: null,
            delivery: null,
            questions: null,
          },
          startedAtMs: 3,
        },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-1",
          delta: "Updated src/unloaded.ts. ",
        },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-1",
          delta: "Acceptance: bun test passed (4/4).",
        },
      },
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: makeTurn("turn-1", "completed", [], { itemsView: "notLoaded" }),
        },
      },
    ];

    const session = await startSession([
      ...baseHandshake(),
      { kind: "notify", after: "turn/start", frames: notifications },
    ]);
    sessions.push(session);

    const result = await session.callWork();
    expect(result.isError ?? false).toBe(false);
    const rawText = result.content[0]?.text ?? "";
    const payload = JSON.parse(rawText) as {
      summary: string;
      changed_files: string[];
    };
    expect(payload.summary).toBe("Updated src/unloaded.ts. Acceptance: bun test passed (4/4).");
    expect(payload.changed_files).toEqual(["src/unloaded.ts"]);
    expect(rawText).not.toContain("UNLOADED_STDOUT_NOISE");
    expect(rawText).not.toContain("UNLOADED_COMMENTARY_NOISE");
  });

  test("falls back to bare item/agentMessage/delta when phase metadata is absent", async () => {
    const notifications: ServerNotification[] = [
      {
        method: "item/commandExecution/outputDelta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "cmd-1",
          delta: "BARE_STDOUT_NOISE\n",
        },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-bare",
          delta: "Changed src/bare.ts; tests green.",
        },
      },
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: makeTurn("turn-1", "completed", [], { itemsView: "notLoaded" }),
        },
      },
    ];

    const session = await startSession([
      ...baseHandshake(),
      { kind: "notify", after: "turn/start", frames: notifications },
    ]);
    sessions.push(session);

    const result = await session.callWork();
    expect(result.isError ?? false).toBe(false);
    const rawText = result.content[0]?.text ?? "";
    const payload = JSON.parse(rawText) as { summary: string; changed_files: string[] };
    expect(payload.summary).toBe("Changed src/bare.ts; tests green.");
    expect(payload.changed_files).toEqual([]);
    expect(rawText).not.toContain("BARE_STDOUT_NOISE");
  });

  test("failed turn maps to isError: true with concise error and drops streamed stdout/deltas", async () => {
    const longDetails = `DETAIL_START ${"x".repeat(320)} DETAIL_END_OVERFLOW`;
    const notifications: ServerNotification[] = [
      {
        method: "item/commandExecution/outputDelta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "cmd-1",
          delta: "FAIL_STDOUT_NOISE\n",
        },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-1",
          delta: "FAIL_DELTA_NOISE",
        },
      },
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: makeTurn("turn-1", "failed", [], {
            error: {
              message: "acceptance suite failed",
              codexErrorInfo: "sandboxError",
              additionalDetails: longDetails,
              misalignment: null,
            },
          }),
        },
      },
    ];

    const session = await startSession([
      ...baseHandshake(),
      { kind: "notify", after: "turn/start", frames: notifications },
    ]);
    sessions.push(session);

    const result = await session.callWork();
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("failed");
    expect(text).toContain("acceptance suite failed");
    expect(text).toContain("[sandboxError]");
    expect(text).toContain("DETAIL_START");
    expect(text).not.toContain("DETAIL_END_OVERFLOW");
    expect(text).not.toContain("FAIL_STDOUT_NOISE");
    expect(text).not.toContain("FAIL_DELTA_NOISE");
    expect(text).not.toContain('"misalignment":null');
    expect(session.createdClients[0]?.listenerCount).toBe(0);
  });

  test("interrupted turn maps to isError: true without leaking streamed stdout/deltas", async () => {
    const notifications: ServerNotification[] = [
      {
        method: "item/commandExecution/outputDelta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "cmd-1",
          delta: "INTERRUPT_STDOUT_NOISE\n",
        },
      },
      {
        method: "item/agentMessage/delta",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "msg-1",
          delta: "INTERRUPT_DELTA_NOISE",
        },
      },
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: makeTurn("turn-1", "interrupted"),
        },
      },
    ];

    const session = await startSession([
      ...baseHandshake(),
      { kind: "notify", after: "turn/start", frames: notifications },
    ]);
    sessions.push(session);

    const result = await session.callWork();
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("interrupted");
    expect(text).toContain("no error detail");
    expect(text).not.toContain("INTERRUPT_STDOUT_NOISE");
    expect(text).not.toContain("INTERRUPT_DELTA_NOISE");
    expect(session.createdClients[0]?.listenerCount).toBe(0);
  });
});

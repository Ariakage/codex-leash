import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexClient, CodexClientError } from "./codex-client.js";
import type { MessagePhase } from "./generated/MessagePhase.js";
import type { ServerNotification, ServerRequest } from "./generated/index.js";
import type {
  AgentMessageDeltaNotification,
  ItemCompletedNotification,
  ItemStartedNotification,
  ThreadStartParams,
  ThreadStartResponse,
  Turn,
} from "./generated/v2/index.js";
import {
  decideCommandApproval,
  decideFileChangeApproval,
  type ApprovalReport,
} from "./approval-policy.js";
import {
  CODEX_RESET_DESCRIPTION,
  CODEX_RESET_FIELDS,
  CODEX_WORK_DESCRIPTION,
  CODEX_WORK_FIELDS,
  INSTRUCTIONS,
} from "./prompts.js";
import { ThreadStore, defaultThreadStorePath } from "./thread-store.js";

export interface ServerDeps {
  /**
   * Factory for the app-server client. Receives the approval handler to
   * install so custom factories (tests, smoke runs) keep the policy wired.
   */
  createClient?: (clientOptions: {
    handleServerRequest: (request: ServerRequest) => unknown;
  }) => CodexClient;
  /** Thread store location; defaults to ~/.cache/codex-leash/threads.json. */
  storePath?: string;
}

function composePrompt(prompt: string, allowedFiles: string[] | undefined): string {
  if (!allowedFiles || allowedFiles.length === 0) return prompt;
  const list = allowedFiles.map((file) => `- ${file}`).join("\n");
  return `You may only modify the following files (stay within this scope):\n${list}\n\n${prompt}`;
}

interface TurnSummary {
  summary: string;
  changedFiles: string[];
}

interface CollectedTurnEvents {
  completedItems: unknown[];
  agentDeltas: Map<string, string[]>;
  startedPhases: Map<string, MessagePhase | null>;
}

interface TurnCollector {
  collect: (turnId: string) => CollectedTurnEvents;
  dispose: () => void;
}

function parsePhase(value: unknown): MessagePhase | null {
  if (value === "commentary" || value === "partial_answer" || value === "final_answer") {
    return value;
  }
  return null;
}

/**
 * Subscribe to a turn's streamed items and deltas on a thread before turn/start
 * so completions delivered via item/completed or item/agentMessage/delta are
 * captured without retaining stdout, command output, or tool-call noise.
 */
function createTurnCollector(appServer: CodexClient, threadId: string): TurnCollector {
  interface TurnBucket {
    completedItems: unknown[];
    agentDeltas: Map<string, string[]>;
    startedPhases: Map<string, MessagePhase | null>;
  }
  const byTurn = new Map<string, TurnBucket>();
  const bucketFor = (turnId: string): TurnBucket => {
    let bucket = byTurn.get(turnId);
    if (!bucket) {
      bucket = {
        completedItems: [],
        agentDeltas: new Map(),
        startedPhases: new Map(),
      };
      byTurn.set(turnId, bucket);
    }
    return bucket;
  };

  const unsubscribe =
    typeof appServer.onNotification === "function"
      ? appServer.onNotification((notification: ServerNotification) => {
          if (notification.method === "item/started") {
            const params = notification.params as Partial<ItemStartedNotification> | undefined;
            if (params?.threadId !== threadId || typeof params.turnId !== "string") return;
            const item = params.item as unknown as Record<string, unknown> | undefined;
            if (
              typeof item === "object" &&
              item !== null &&
              item.type === "agentMessage" &&
              typeof item.id === "string"
            ) {
              bucketFor(params.turnId).startedPhases.set(item.id, parsePhase(item.phase));
            }
          } else if (notification.method === "item/agentMessage/delta") {
            const params = notification.params as
              | Partial<AgentMessageDeltaNotification>
              | undefined;
            if (
              params?.threadId !== threadId ||
              typeof params.turnId !== "string" ||
              typeof params.itemId !== "string" ||
              typeof params.delta !== "string"
            ) {
              return;
            }
            const deltas = bucketFor(params.turnId).agentDeltas;
            const chunks = deltas.get(params.itemId) ?? [];
            chunks.push(params.delta);
            deltas.set(params.itemId, chunks);
          } else if (notification.method === "item/completed") {
            const params = notification.params as Partial<ItemCompletedNotification> | undefined;
            if (params?.threadId !== threadId || typeof params.turnId !== "string") return;
            if (typeof params.item === "object" && params.item !== null) {
              bucketFor(params.turnId).completedItems.push(params.item);
            }
          }
          // Streaming command stdout, tool-call outputs, and reasoning deltas are
          // intentionally dropped here so they never accumulate in memory.
        })
      : () => {};

  return {
    collect: (turnId: string): CollectedTurnEvents =>
      byTurn.get(turnId) ?? {
        completedItems: [],
        agentDeltas: new Map(),
        startedPhases: new Map(),
      },
    dispose: () => {
      unsubscribe();
      byTurn.clear();
    },
  };
}

/**
 * Reduce a completed turn to the concise result the orchestrator sees:
 * the agent's final messages (preferring final_answer over commentary) and
 * the unique set of completed file-change paths. Wire data is validated
 * field by field — a malformed item is skipped, never a crash.
 */
function summarizeTurn(turn: Turn, collected?: CollectedTurnEvents): TurnSummary {
  const mergedItems: unknown[] = [];
  const itemIndexById = new Map<string, number>();
  const mergeItem = (item: unknown) => {
    if (typeof item !== "object" || item === null) return;
    const id = (item as Record<string, unknown>).id;
    if (typeof id === "string" && id.length > 0) {
      const existingIndex = itemIndexById.get(id);
      if (existingIndex !== undefined) {
        mergedItems[existingIndex] = item;
        return;
      }
      itemIndexById.set(id, mergedItems.length);
    }
    mergedItems.push(item);
  };

  for (const item of collected?.completedItems ?? []) mergeItem(item);
  const turnItems = Array.isArray(turn.items) ? (turn.items as unknown[]) : [];
  for (const item of turnItems) mergeItem(item);

  const candidates: Array<{ text: string; phase: MessagePhase | null }> = [];
  const coveredTextItemIds = new Set<string>();
  const files: string[] = [];

  for (const item of mergedItems) {
    const record = item as Record<string, unknown>;
    if (record.type === "agentMessage" && typeof record.text === "string") {
      const id = typeof record.id === "string" ? record.id : undefined;
      if (record.text.length > 0) {
        if (id) coveredTextItemIds.add(id);
        candidates.push({ text: record.text, phase: parsePhase(record.phase) });
      }
    } else if (
      record.type === "fileChange" &&
      // Only completed patches count as changed files — a failed or
      // declined patch never touched the disk.
      record.status === "completed" &&
      Array.isArray(record.changes)
    ) {
      for (const change of record.changes) {
        if (typeof change === "object" && change !== null) {
          const path = (change as Record<string, unknown>).path;
          if (typeof path === "string") files.push(path);
        }
      }
    }
  }

  // Fallback for turns whose turn/completed leaves items unloaded and did not
  // emit an authoritative item/completed agentMessage with non-empty text.
  if (collected) {
    for (const [itemId, chunks] of collected.agentDeltas) {
      if (coveredTextItemIds.has(itemId)) continue;
      const text = chunks.join("");
      if (text.length > 0) {
        candidates.push({ text, phase: collected.startedPhases.get(itemId) ?? null });
      }
    }
  }

  const nonEmpty = candidates.filter((entry) => entry.text.trim().length > 0);
  const finalOnly = nonEmpty.filter((entry) => entry.phase === "final_answer");
  const nonCommentary = nonEmpty.filter((entry) => entry.phase !== "commentary");
  const selected =
    finalOnly.length > 0 ? finalOnly : nonCommentary.length > 0 ? nonCommentary : nonEmpty;

  return {
    summary: selected.map((entry) => entry.text).join("\n\n").trim(),
    changedFiles: [...new Set(files)],
  };
}

function textResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }] };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

export function createServer(deps: ServerDeps = {}): McpServer {
  const store = new ThreadStore(deps.storePath ?? defaultThreadStorePath());
  let client: CodexClient | null = null;
  let clientBoot: Promise<CodexClient> | null = null;

  // Per-thread approval contexts: the policy decides against the dispatching
  // workspace, and declines land in the codex_work payload. Keyed by
  // threadId; concurrent dispatches on the same cached thread share the
  // entry via refcount so a sibling finishing early cannot orphan a running
  // turn's context (its reports stay collectable).
  interface ApprovalEntry {
    cwd: string;
    reports: ApprovalReport[];
    refcount: number;
  }
  const approvalContexts = new Map<string, ApprovalEntry>();

  const handleServerRequest = (request: ServerRequest): unknown => {
    if (request.method === "item/commandExecution/requestApproval") {
      const context = approvalContexts.get(request.params.threadId);
      if (!context) {
        // Unknown thread — be conservative, note it on stderr.
        process.stderr.write(
          `[codex-leash] approval for unknown thread ${request.params.threadId} declined\n`,
        );
        return { decision: "decline" };
      }
      const decided = decideCommandApproval(request.params, context.cwd);
      if (decided.report) context.reports.push(decided.report);
      return { decision: decided.decision };
    }
    if (request.method === "item/fileChange/requestApproval") {
      const context = approvalContexts.get(request.params.threadId);
      if (!context) {
        process.stderr.write(
          `[codex-leash] file change approval for unknown thread ${request.params.threadId} declined\n`,
        );
        return { decision: "decline" };
      }
      const decided = decideFileChangeApproval(request.params, context.cwd);
      if (decided.report) context.reports.push(decided.report);
      return { decision: decided.decision };
    }
    if (request.method === "applyPatchApproval" || request.method === "execCommandApproval") {
      // Legacy v1 approval types: conservatively denied. 0.171.0's documented
      // surface uses the item/* requests; these still answer to prevent hangs.
      const context = approvalContexts.get(
        (request.params as unknown as { conversationId?: string }).conversationId ?? "",
      );
      const report: ApprovalReport = {
        method: request.method,
        reason: "legacy approval type conservatively declined",
      };
      context?.reports.push(report);
      return {
        decision: { denied: { rejection: "codex-leash: legacy approval types are declined" } },
      };
    }
    // item/permissions/requestApproval, item/tool/requestUserInput,
    // mcpServer/elicitation/request, item/tool/call,
    // account/chatgptAuthTokens/refresh, attestation/generate: no policy
    // yet — answer with a JSON-RPC error so the server never hangs waiting
    // for a client response.
    throw new CodexClientError(`codex-leash: no handler for server request ${request.method}`);
  };

  const createClient =
    deps.createClient ?? ((clientOptions) => new CodexClient(clientOptions));

  const bootAppServer = async (): Promise<CodexClient> => {
    const fresh = createClient({ handleServerRequest });
    await fresh.start();
    try {
      await fresh.initialize();
    } catch (error) {
      // A failed handshake must not leave a half-started child behind.
      await fresh.close().catch(() => {});
      throw error;
    }
    return fresh;
  };

  // The app-server child starts lazily on the first codex_work. Concurrent
  // cold calls share one boot (single flight); a dead child is recreated;
  // a failed boot resets so the next call retries cleanly.
  const getAppServer = (): Promise<CodexClient> => {
    if (client !== null && client.dead) {
      client = null;
      clientBoot = null;
    }
    if (client !== null) return Promise.resolve(client);
    if (clientBoot === null) {
      clientBoot = bootAppServer().then(
        (fresh) => {
          client = fresh;
          return fresh;
        },
        (error: unknown) => {
          clientBoot = null;
          throw error;
        },
      );
    }
    return clientBoot;
  };

  const closeAppServer = (): Promise<void> => {
    const current = client;
    client = null;
    clientBoot = null;
    return current ? current.close() : Promise.resolve();
  };

  const server = new McpServer(
    { name: "codex-leash", version: "0.1.0" },
    { instructions: INSTRUCTIONS },
  );

  // Wire teardown: closing the MCP server also reaps the app-server child,
  // so embedders (tests, smoke runs, hosts) never leak it on server.close().
  const originalClose = server.close.bind(server);
  server.close = async (): Promise<void> => {
    await originalClose();
    await closeAppServer().catch(() => {});
  };

  server.registerTool(
    "codex_work",
    {
      description: CODEX_WORK_DESCRIPTION,
      inputSchema: {
        cwd: z.string().describe(CODEX_WORK_FIELDS.cwd),
        feature_tag: z.string().describe(CODEX_WORK_FIELDS.feature_tag),
        prompt: z.string().describe(CODEX_WORK_FIELDS.prompt),
        effort: z.string().default("medium").describe(CODEX_WORK_FIELDS.effort),
        allowed_files: z.array(z.string()).optional().describe(CODEX_WORK_FIELDS.allowed_files),
      },
    },
    async (args) => {
      const { cwd, feature_tag: featureTag, prompt, effort, allowed_files: allowedFiles } = args;
      try {
        const appServer = await getAppServer();
        const composed = composePrompt(prompt, allowedFiles);

        // Thread routing: resume the cached thread for this (cwd, tag);
        // an expired or unknown thread falls back to a fresh start.
        let threadId: string | null = store.get(cwd, featureTag)?.threadId ?? null;
        let reused = false;
        if (threadId !== null) {
          try {
            await appServer.request("thread/resume", { threadId });
            reused = true;
          } catch (error) {
            // The degrade itself is required (threads are not guaranteed to
            // survive restarts); the cause goes to stderr so operators can
            // tell an expired thread from an overload or timeout.
            process.stderr.write(
              `[codex-leash] thread/resume ${threadId} failed: ${error instanceof Error ? error.message : String(error)}; starting a fresh thread\n`,
            );
            threadId = null;
          }
        }
        if (threadId === null) {
          const started = await appServer.request<ThreadStartParams, ThreadStartResponse>(
            "thread/start",
            { cwd },
          );
          const startedThread = (started as unknown as Record<string, unknown>)?.thread as
            | Record<string, unknown>
            | undefined;
          if (typeof startedThread?.id !== "string") {
            return errorResult("thread/start returned no usable thread id");
          }
          threadId = startedThread.id;
          store.set(cwd, featureTag, threadId);
        }

        // Register the approval context for this dispatch before the turn so
        // mid-turn approval requests resolve against this workspace.
        const entry = approvalContexts.get(threadId) ?? { cwd, reports: [], refcount: 0 };
        entry.refcount += 1;
        approvalContexts.set(threadId, entry);
        const collector = createTurnCollector(appServer, threadId);
        try {
          const turn = await appServer.sendTurn({
            threadId,
            input: [{ type: "text", text: composed, text_elements: [] }],
            effort,
          });
          store.recordTurn(cwd, featureTag);
          const declinedApprovals = approvalContexts.get(threadId)?.reports ?? [];

          const { summary, changedFiles } = summarizeTurn(turn, collector.collect(turn.id));
          const payload: Record<string, unknown> = {
            thread_id: threadId,
            reused,
            summary,
            changed_files: changedFiles,
          };
          if (declinedApprovals.length > 0) {
            payload.declined_approvals = declinedApprovals;
          }
          return textResult(payload);
        } finally {
          collector.dispose();
          const current = approvalContexts.get(threadId);
          if (current) {
            current.refcount -= 1;
            if (current.refcount <= 0) approvalContexts.delete(threadId);
          }
        }
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    "codex_reset",
    {
      description: CODEX_RESET_DESCRIPTION,
      inputSchema: {
        cwd: z.string().describe(CODEX_RESET_FIELDS.cwd),
        feature_tag: z.string().describe(CODEX_RESET_FIELDS.feature_tag),
      },
    },
    async (args) => {
      const { cwd, feature_tag: featureTag } = args;
      try {
        const reset = store.delete(cwd, featureTag);
        return textResult({ reset });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  return server;
}

export async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
  console.error("codex-leash MCP server running on stdio");
}

if (import.meta.main) {
  await main();
}

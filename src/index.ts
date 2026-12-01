import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CodexClient } from "./codex-client.js";
import type { ThreadStartParams, ThreadStartResponse, Turn } from "./generated/v2/index.js";
import {
  CODEX_RESET_DESCRIPTION,
  CODEX_RESET_FIELDS,
  CODEX_WORK_DESCRIPTION,
  CODEX_WORK_FIELDS,
  INSTRUCTIONS,
} from "./prompts.js";
import { ThreadStore, defaultThreadStorePath } from "./thread-store.js";

export interface ServerDeps {
  /** Factory for the app-server client; defaults to a lazy real CodexClient. */
  createClient?: () => CodexClient;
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

/**
 * Reduce a completed turn to the concise result the orchestrator sees:
 * the agent's final messages and the unique set of changed paths.
 * Wire data is validated field by field — a malformed item is skipped,
 * never a crash.
 */
function summarizeTurn(turn: Turn): TurnSummary {
  const messages: string[] = [];
  const files: string[] = [];
  const items = Array.isArray(turn.items) ? (turn.items as unknown[]) : [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (record.type === "agentMessage" && typeof record.text === "string") {
      messages.push(record.text);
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
  return { summary: messages.join("\n\n").trim(), changedFiles: [...new Set(files)] };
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
  const createClient = deps.createClient ?? (() => new CodexClient());
  const store = new ThreadStore(deps.storePath ?? defaultThreadStorePath());
  let client: CodexClient | null = null;
  let clientBoot: Promise<CodexClient> | null = null;

  const bootAppServer = async (): Promise<CodexClient> => {
    const fresh = createClient();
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
    { name: "codex-leash", version: "0.0.0" },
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

        const turn = await appServer.sendTurn({
          threadId,
          input: [{ type: "text", text: composed, text_elements: [] }],
          effort,
        });
        store.recordTurn(cwd, featureTag);

        const { summary, changedFiles } = summarizeTurn(turn);
        return textResult({
          thread_id: threadId,
          reused,
          summary,
          changed_files: changedFiles,
        });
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

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  CODEX_RESET_DESCRIPTION,
  CODEX_RESET_FIELDS,
  CODEX_WORK_DESCRIPTION,
  CODEX_WORK_FIELDS,
  INSTRUCTIONS,
} from "./prompts.js";

function notImplemented(tool: string) {
  return {
    content: [
      { type: "text" as const, text: `${tool}: execution layer lands in M2/M3; not implemented yet` },
    ],
    isError: true,
  };
}

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "codex-leash", version: "0.0.0" },
    { instructions: INSTRUCTIONS },
  );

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
    async () => notImplemented("codex_work"),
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
    async () => notImplemented("codex_reset"),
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

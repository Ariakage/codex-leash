import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CODEX_RESET_DESCRIPTION,
  CODEX_RESET_FIELDS,
  CODEX_WORK_DESCRIPTION,
  CODEX_WORK_FIELDS,
  INSTRUCTIONS,
} from "../src/prompts.js";
import { createServer } from "../src/index.js";

type FieldDescriptions = Record<string, { description?: string; default?: unknown }>;

async function withSurface() {
  const server = createServer();
  const client = new Client({ name: "m1-surface-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { server, client };
}

describe("MCP surface (M1 gates)", () => {
  test("initialize result exposes the instructions copy", async () => {
    const { server, client } = await withSurface();
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    await client.close();
    await server.close();
  });

  test("tools/list returns both tools with the prompts.ts copy", async () => {
    const { server, client } = await withSurface();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["codex_reset", "codex_work"]);

    const work = tools.find((tool) => tool.name === "codex_work");
    const reset = tools.find((tool) => tool.name === "codex_reset");
    expect(work?.description).toBe(CODEX_WORK_DESCRIPTION);
    expect(reset?.description).toBe(CODEX_RESET_DESCRIPTION);

    const workProps = (work?.inputSchema as unknown as { properties?: FieldDescriptions })
      .properties ?? {};
    expect(workProps.cwd?.description).toBe(CODEX_WORK_FIELDS.cwd);
    expect(workProps.feature_tag?.description).toBe(CODEX_WORK_FIELDS.feature_tag);
    expect(workProps.prompt?.description).toBe(CODEX_WORK_FIELDS.prompt);
    expect(workProps.effort?.description).toBe(CODEX_WORK_FIELDS.effort);
    expect(workProps.effort?.default).toBe("medium");
    expect(workProps.allowed_files?.description).toBe(CODEX_WORK_FIELDS.allowed_files);

    const resetProps = (reset?.inputSchema as unknown as { properties?: FieldDescriptions })
      .properties ?? {};
    expect(resetProps.cwd?.description).toBe(CODEX_RESET_FIELDS.cwd);
    expect(resetProps.feature_tag?.description).toBe(CODEX_RESET_FIELDS.feature_tag);

    await client.close();
    await server.close();
  });

  test("placeholder handlers report not-implemented as tool errors", async () => {
    const { server, client } = await withSurface();
    const work = await client.callTool({
      name: "codex_work",
      arguments: { cwd: "/tmp", feature_tag: "probe", prompt: "probe" },
    });
    expect(work.isError).toBe(true);
    const reset = await client.callTool({
      name: "codex_reset",
      arguments: { cwd: "/tmp", feature_tag: "probe" },
    });
    expect(reset.isError).toBe(true);
    await client.close();
    await server.close();
  });
});

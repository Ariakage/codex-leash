/**
 * Smoke test: a full codex_work round trip against the real local
 * `codex app-server`, driven through the MCP layer.
 *
 * Asserts:
 * 1. The first codex_work opens a fresh thread (reused=false) and completes
 *    a real turn with a summary.
 * 2. The second codex_work on the same (cwd, feature_tag) resumes the thread
 *    (reused=true).
 * 3. codex_reset drops the mapping.
 *
 * Uses a scratch directory and a throwaway thread store; costs two real
 * model turns at effort=low. Run via `bun run smoke-work`.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../src/index.js";
import { CodexClient } from "../src/codex-client.js";

class SmokeFailure extends Error {}

/** Throws instead of exiting so the outer catch can reap resources first. */
function fail(message: string): never {
  throw new SmokeFailure(message);
}

interface WorkPayload {
  thread_id: string;
  reused: boolean;
  summary: string;
  changed_files: string[];
}

const dir = await mkdtemp(join(tmpdir(), "codex-leash-smoke-work-"));
const storePath = join(dir, "threads.json");

const server = createServer({
  storePath,
  createClient: () => new CodexClient({ requestTimeoutMs: 180_000 }),
});
const client = new Client({ name: "codex-leash-smoke", version: "0.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

const args = {
  cwd: dir,
  feature_tag: "smoke",
  prompt: "Reply with exactly the word: ok",
  effort: "low",
};

async function callWork(): Promise<{ isError?: boolean; text: string }> {
  // The MCP SDK's default request timeout is 60s — far too short for a real
  // turn, so the callTool timeout is raised explicitly. Note the v1 SDK's
  // signature: callTool(params, resultSchema?, options?) — options is third.
  const result = await client.callTool(
    { name: "codex_work", arguments: args },
    undefined,
    { timeout: 300_000 },
  );
  const content = result.content as Array<{ type: string; text: string }>;
  return { isError: result.isError, text: content[0]?.text ?? "" };
}

async function main(): Promise<void> {
  const first = await callWork();
  if (first.isError) fail(`first codex_work returned an error: ${first.text.slice(0, 300)}`);
  const firstPayload = JSON.parse(first.text) as WorkPayload;
  if (!firstPayload.thread_id) fail("first codex_work returned no thread_id");
  if (firstPayload.reused !== false) fail("first codex_work should open a fresh thread");
  if (!firstPayload.summary.trim()) fail("first codex_work returned an empty summary");
  if (!firstPayload.summary.toLowerCase().includes("ok")) {
    fail(`first codex_work summary does not acknowledge the prompt: ${JSON.stringify(firstPayload.summary.slice(0, 120))}`);
  }
  console.error(`PASS: first codex_work ok (thread_id=${firstPayload.thread_id.slice(0, 8)}…, summary=${JSON.stringify(firstPayload.summary.slice(0, 60))})`);

  const second = await callWork();
  if (second.isError) fail(`second codex_work returned an error: ${second.text.slice(0, 300)}`);
  const secondPayload = JSON.parse(second.text) as WorkPayload;
  if (secondPayload.reused !== true) {
    fail(`second codex_work should resume the thread (reused=${secondPayload.reused})`);
  }
  if (secondPayload.thread_id !== firstPayload.thread_id) {
    fail("resumed thread_id differs from the first call");
  }
  console.error("PASS: second codex_work resumed the cached thread (reused=true)");

  const resetResult = await client.callTool({
    name: "codex_reset",
    arguments: { cwd: dir, feature_tag: "smoke" },
  });
  if (resetResult.isError) fail("codex_reset returned an error");
  const resetText = (resetResult.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}";
  if ((JSON.parse(resetText) as { reset: boolean }).reset !== true) {
    fail("codex_reset did not report a removed mapping");
  }
  console.error("PASS: codex_reset dropped the mapping");
}

try {
  await main();
  await client.close();
  await server.close();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  console.error("SMOKE-WORK PASS");
  process.exit(0);
} catch (error) {
  // Every failure path still reaps the scratch dir and the connections.
  await client.close().catch(() => {});
  await server.close().catch(() => {});
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  if (error instanceof SmokeFailure) {
    console.error(`FAIL: ${error.message}`);
  } else {
    console.error(`FAIL: unexpected ${error instanceof Error ? error.stack : String(error)}`);
  }
  process.exit(1);
}

/**
 * Manual e2e recipe: real-time monitoring of a codex-leash dispatch through
 * the Codex Desktop App / TUI remote view.
 *
 * This script assumes a human is driving the observation. It:
 *   1. Connects to an externally started `codex app-server` over ws:// or
 *      unix:// (CODEX_ENDPOINT) and proves the endpoint is alive.
 *   2. Prints the exact steps to observe a live turn in another terminal,
 *      branched on the endpoint scheme.
 *
 * Run via `bun run verify-ws` AFTER starting the external server. A blank or
 * stdio CODEX_ENDPOINT is rejected — this recipe verifies remote transports.
 */
import { CodexClient, CodexClientError, resolveEndpoint } from "../src/codex-client.js";

class VerifyFailure extends Error {}

process.on("uncaughtException", (error) => {
  if (error instanceof VerifyFailure) {
    console.error(`FAIL: ${error.message}`);
    process.exit(1);
  }
  console.error(`FAIL: unexpected ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});

function fail(message: string): never {
  throw new VerifyFailure(message);
}

const raw = process.env.CODEX_ENDPOINT ?? "ws://127.0.0.1:4500";
if (raw.trim() === "" || raw.trim() === "stdio") {
  fail("CODEX_ENDPOINT must name a remote endpoint (ws://, wss://, or unix://) for this recipe");
}
const endpoint = resolveEndpoint(raw);
const shown = endpoint.url;
console.error(`Target endpoint: ${shown}`);
console.error("");

// Scheme-specific prerequisite text.
if (shown.startsWith("ws+unix://")) {
  console.error("Prerequisites (run in a separate terminal, keep it open):");
  console.error("  - Default control socket:  codex app-server daemon start");
  console.error("  - Or an explicit socket:    codex app-server --listen unix://<path>");
} else {
  console.error("Prerequisites (run in a separate terminal, keep it open):");
  console.error(`  codex app-server --listen ${raw}`);
}
console.error("");

const client = new CodexClient({
  endpoint: raw,
  requestTimeoutMs: 30_000,
  handshakeTimeoutMs: 30_000,
});

try {
  await client.start();
  const response = await client.initialize();
  console.error(
    `PASS: endpoint alive (userAgent=${response.userAgent}, platform=${response.platformFamily}/${response.platformOs})`,
  );
  await client.close();
} catch (error) {
  if (error instanceof VerifyFailure) throw error;
  const message = error instanceof CodexClientError ? error.message : String(error);
  const hint = shown.startsWith("ws+unix://")
    ? "codex app-server daemon start   (default control socket)"
    : `codex app-server --listen ${raw}`;
  fail(`cannot reach ${shown} — start the server first:\n  ${hint}\n(detail: ${message})`);
}

console.error("");
console.error("Observation recipe (the human part):");
console.error("  1. In a second terminal, attach the live TUI:");
console.error(`       codex --remote ${shown}`);
console.error("  2. Dispatch work through codex-leash (any MCP client pointing at");
console.error("     this bridge, e.g. an agy/Gemini session calling codex_work).");
console.error("  3. Expected observations in the --remote TUI as the turn runs:");
console.error("     - the dispatched task prompt appears as the turn input;");
console.error("     - streamed agent messages and command executions scroll live;");
console.error("     - file diffs appear for each applied patch;");
console.error("     - the turn ends with the same completion status codex_work");
console.error("       returns (completed / interrupted / failed).");
console.error("");
console.error("VERIFY-WS PASS (endpoint verified; manual observation is yours to run)");
process.exit(0);

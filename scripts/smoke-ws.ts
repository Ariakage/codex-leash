/**
 * Smoke test: initialize against a real `codex app-server` listening on a
 * WebSocket, selected via CODEX_ENDPOINT / the endpoint option.
 *
 * Spawns `codex app-server --listen ws://127.0.0.1:4500`, waits for the
 * listener, connects the CodexClient over ws://, asserts the initialize
 * handshake, and tears both sides down cleanly — on success AND on every
 * failure path.
 *
 * Run via `bun run smoke-ws`. Requires a logged-in local codex CLI.
 */
import { spawn } from "node:child_process";
import { CodexClient, CodexClientError } from "../src/codex-client.js";

const ENDPOINT = "ws://127.0.0.1:4500";

class SmokeFailure extends Error {}

/** Throws so the top-level catch reaps the child before exiting. */
function fail(message: string): never {
  throw new SmokeFailure(message);
}

const version = spawn("codex", ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
version.on("error", () => fail("codex CLI not found in PATH"));
let versionText = "";
version.stdout.on("data", (chunk: Buffer) => (versionText += chunk.toString()));
await new Promise<void>((resolve) => version.once("exit", resolve));
console.error(`codex version: ${versionText.trim()}`);

const server = spawn("codex", ["app-server", "--listen", ENDPOINT], {
  stdio: ["ignore", "pipe", "pipe"],
});
server.stderr.on("data", (chunk: Buffer) => {
  process.stderr.write(`[app-server] ${chunk}`);
});

/** Await the child's exit; resolves immediately if it already exited. */
function awaitExit(child: ReturnType<typeof spawn>, graceMs: number): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve) => {
    const done = (code: number | null, signal: string | null) => resolve({ code, signal });
    // Bun leaves exitCode undefined (not null) while the child lives, so
    // test for a settled state, not for non-null.
    if (typeof child.exitCode === "number" || child.signalCode) {
      done(child.exitCode, child.signalCode);
      return;
    }
    const killer = setTimeout(() => child.kill("SIGKILL"), graceMs);
    child.once("exit", (code, signal) => {
      clearTimeout(killer);
      done(code, signal);
    });
    child.kill("SIGTERM");
  });
}

try {
  // The real app-server takes seconds to start listening; poll-connect with
  // backoff instead of guessing a fixed delay. The probe that connects also
  // performs the ONLY initialize — the protocol rejects a second one.
  const deadline = Date.now() + 60_000;
  let lastError: unknown = null;
  let client: CodexClient | null = null;
  let response: Awaited<ReturnType<CodexClient["initialize"]>> | null = null;
  while (Date.now() < deadline) {
    const probe = new CodexClient({
      endpoint: ENDPOINT,
      requestTimeoutMs: 30_000,
      handshakeTimeoutMs: 30_000,
    });
    try {
      await probe.start();
      response = await probe.initialize();
      client = probe;
      break;
    } catch (error) {
      lastError = error;
      await probe.close().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  if (!client || !response) {
    fail(
      `app-server did not accept connections on ${ENDPOINT} within 60s: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }
  if (!response.userAgent) fail("initialize response did not carry a userAgent");
  console.error(`PASS: ws endpoint ${ENDPOINT} connected (userAgent=${response.userAgent})`);
  console.error(`PASS: platform ${response.platformFamily}/${response.platformOs}`);
  await client.close();
  console.error("PASS: clean client teardown");
} catch (error) {
  const message =
    error instanceof SmokeFailure
      ? error.message
      : `unexpected ${error instanceof CodexClientError ? error.message : error instanceof Error ? error.stack : String(error)}`;
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
} finally {
  const exit = await awaitExit(server, 5_000);
  if (exit.code === 0 || exit.signal === "SIGTERM") {
    console.error("PASS: app-server exited cleanly after SIGTERM");
  } else if (exit.signal === "SIGKILL") {
    console.error(`FAIL: app-server needed the SIGKILL backstop (code=${exit.code})`);
    process.exitCode = 1;
  } else {
    console.error(`NOTE: app-server exited with code=${exit.code}`);
  }
}
if (process.exitCode === 1) process.exit(1);
console.error("SMOKE-WS PASS");
process.exit(0);

/**
 * Smoke test: initialize against the real local `codex app-server` over stdio.
 *
 * Asserts:
 * 1. The initialize handshake completes with a plausible InitializeResponse
 *    (the id-less `initialized` notification is sent only after the response,
 *    per modules.md).
 * 2. Every stdout line parses as a JSON-RPC frame (stdout purity).
 * 3. The server exits on its own with code 0 after stdin closes — a SIGKILL
 *    backstop firing is a FAIL, not a pass.
 *
 * Run via `bun run smoke-stdio`. Requires a logged-in local codex CLI.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

function fail(message: string): never {
  console.error(`FAIL: ${message}`);
  process.exit(1);
}

const version = spawn("codex", ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
version.on("error", () => fail("codex CLI not found in PATH"));
let versionText = "";
version.stdout.on("data", (chunk: Buffer) => (versionText += chunk.toString()));
await new Promise<void>((resolve) => version.once("exit", resolve));
console.error(`codex version: ${versionText.trim()}`);

const child = spawn("codex", ["app-server"], { stdio: ["pipe", "pipe", "pipe"] });
child.on("error", (error) => fail(`failed to spawn codex app-server: ${error.message}`));

let stdoutLines = 0;
let parseFailures = 0;
let initializeResult: { userAgent?: string; platformOs?: string } | undefined;
let initializeError: unknown;

child.stderr.on("data", (chunk: Buffer) => {
  process.stderr.write(`[app-server] ${chunk}`);
});

const stdoutDone = new Promise<void>((resolve) => {
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", (line: string) => {
    stdoutLines += 1;
    try {
      const frame = JSON.parse(line) as Record<string, unknown>;
      if (frame.id === 1 && typeof frame.result === "object" && frame.result !== null) {
        initializeResult = frame.result as { userAgent?: string; platformOs?: string };
      }
      if (frame.id === 1 && frame.error) initializeError = frame.error;
    } catch {
      parseFailures += 1;
      console.error(`STDOUT PURITY VIOLATION: ${line.slice(0, 120)}`);
    }
  });
  lines.on("close", resolve);
});

// Send initialize; the `initialized` notification follows only after the
// response arrives (documented handshake order).
child.stdin!.write(
  `${JSON.stringify({
    method: "initialize",
    id: 1,
    params: {
      clientInfo: { name: "codex-leash-smoke", title: null, version: "0.0.0" },
      capabilities: null,
    },
  })}\n`,
);

// The real app-server can take several seconds to answer initialize on a
// cold start, so poll for the response instead of using a fixed delay.
const deadline = Date.now() + 30_000;
while (initializeResult === undefined && initializeError === undefined && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 250));
}
if (initializeResult === undefined && initializeError === undefined) {
  fail("initialize did not produce a response within 30s");
}
child.stdin!.write(`${JSON.stringify({ method: "initialized" })}\n`);

// Drain trailing frames until stdout is quiet for 300ms (tolerates slow
// post-initialize notifications without a fixed delay).
await new Promise<void>((resolve) => {
  let lastLineAt = Date.now();
  const poll = setInterval(() => {
    if (Date.now() - lastLineAt >= 300) {
      clearInterval(poll);
      resolve();
    }
  }, 100);
  child.stdout!.on("data", () => (lastLineAt = Date.now()));
});

child.stdin!.end();

let backstopFired = false;
const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
const timeout = setTimeout(() => {
  backstopFired = true;
  child.kill("SIGKILL");
}, 10_000);
const exitCode = await exited;
clearTimeout(timeout);
await stdoutDone;

if (parseFailures > 0) fail(`${parseFailures} stdout line(s) failed to parse as JSON-RPC`);
if (initializeError) fail(`initialize returned an error: ${JSON.stringify(initializeError)}`);
if (!initializeResult?.userAgent) fail("initialize response did not carry a userAgent");
if (backstopFired) fail("app-server did not exit within 10s after stdin close (SIGKILL backstop fired)");
if (exitCode !== 0) fail(`app-server exited with code=${exitCode}`);

console.error(`PASS: initialize ok (userAgent=${initializeResult.userAgent}, platformOs=${initializeResult.platformOs ?? "?"})`);
console.error(`PASS: stdout purity ok (${stdoutLines} line(s), all JSON-RPC)`);
console.error(`PASS: clean exit (code=${exitCode})`);
process.exit(0);

/**
 * Scripted fake codex app-server for tests.
 *
 * Protocol (verified against src/generated and the official app-server docs):
 * newline-delimited JSON-RPC 2.0 over stdio; the client sends `initialize`,
 * then the id-less `initialized` notification, then business requests.
 *
 * A script is an array of steps. Each step is one of:
 *   { kind: "respond", method, result }   — respond to the next request with `method`
 *   { kind: "fail", method, code?, message } — answer `method` with a JSON-RPC error
 *   { kind: "overload", method, times }   — reply -32001 `times` times, then fall through
 *   { kind: "notify", after, frame|frames } — release on each answered `after` request, one entry per trigger;
 *     `after` may also be "serverRequest:<id>", firing when the client's
 *     response to that reverse request arrives (realistic mid-turn ordering)
 *   { kind: "serverRequest", after, frame } — send a reverse request right after `after` is answered
 *
 * The fake server appends every client frame and every recorded response to a
 * JSON dump file (argv[3]) when stdin ends or SIGTERM arrives, so the test
 * process can assert on the exact wire traffic after closing the client.
 */
import { writeFileSync } from "node:fs";
import type { ServerNotification, ServerRequest } from "../../src/generated/index.js";

export type ScriptStep =
  | { kind: "respond"; method: string; result: unknown }
  | { kind: "fail"; method: string; code?: number; message: string }
  | { kind: "overload"; method: string; times: number }
  | { kind: "notify"; after: string; frame?: ServerNotification; frames?: ServerNotification[] }
  | { kind: "serverRequest"; after: string; frame: ServerRequest };

interface Dump {
  frames: Array<Record<string, unknown>>;
  sent: Array<Record<string, unknown>>;
  serverRequestResponses: Array<{ id: unknown; result?: unknown; error?: unknown }>;
}

export function runFakeAppServer(script: ScriptStep[], dumpPath: string): Dump {
  const dump: Dump = { frames: [], sent: [], serverRequestResponses: [] };
  // Live dump: rewrite after every recorded event so tests can read the
  // wire traffic while the child is still running.
  const flush = () => {
    try {
      writeFileSync(dumpPath, JSON.stringify(dump));
    } catch {
      // best effort — the test will fail on a missing dump
    }
  };
  process.on("SIGTERM", () => {
    // Drain any buffered stdin lines before flushing: SIGTERM can beat the
    // last data events, and dropping them would lose the final frames from
    // the dump.
    processBuffer();
    flush();
    process.exit(0);
  });
  process.stdin.on("end", () => {
    flush();
    process.exit(0);
  });

  const send = (payload: unknown) => {
    dump.sent.push(payload as Record<string, unknown>);
    flush();
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  // Steps that must run before their scripted method can be answered.
  const waiting = new Map<
    string,
    Array<{
      kind: "respond" | "fail" | "overload";
      result?: unknown;
      times?: number;
      sent: number;
    }>
  >();
  const notifications = new Map<string, ServerNotification[][]>();
  const serverRequests = new Map<string, ServerRequest[]>();

  for (const step of script) {
    if (step.kind === "respond") {
      const list = waiting.get(step.method) ?? [];
      list.push({ kind: "respond", result: step.result, sent: 0 });
      waiting.set(step.method, list);
    } else if (step.kind === "fail") {
      const list = waiting.get(step.method) ?? [];
      list.push({ kind: "fail", result: step, sent: 0 });
      waiting.set(step.method, list);
    } else if (step.kind === "overload") {
      const list = waiting.get(step.method) ?? [];
      list.push({ kind: "overload", times: step.times, sent: 0 });
      waiting.set(step.method, list);
    } else if (step.kind === "notify") {
      const frames = step.frames ?? (step.frame ? [step.frame] : []);
      const list = notifications.get(step.after) ?? [];
      list.push(frames);
      notifications.set(step.after, list);
    } else {
      const list = serverRequests.get(step.after) ?? [];
      list.push(step.frame);
      serverRequests.set(step.after, list);
    }
  }

  // Each trigger (an answered request of the bound method) releases exactly
  // ONE queued entry, so multi-round scripts deliver one batch per round.
  const drainAfter = (method: string) => {
    const notes = notifications.get(method);
    if (notes && notes.length > 0) {
      const batch = notes.shift()!;
      for (const frame of batch) {
        send({ method: frame.method, params: frame.params });
      }
      if (notes.length === 0) notifications.delete(method);
    }
    const requests = serverRequests.get(method);
    if (requests && requests.length > 0) {
      const frame = requests.shift()!;
      send({ method: frame.method, id: frame.id, params: frame.params });
      if (requests.length === 0) serverRequests.delete(method);
    }
  };

  const handleLine = (line: string) => {
    if (line.trim().length === 0) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    dump.frames.push(frame);
    flush();
    if (typeof frame.method === "string") {
      if (frame.id === undefined) return; // client notification (initialized)
      const method = frame.method;
      const list = waiting.get(method);
      if (!list || list.length === 0) return; // no scripted response — let it time out
      const step = list[0];
      if (step.kind === "overload") {
        step.sent += 1;
        send({ id: frame.id, error: { code: -32001, message: "Server overloaded; retry later." } });
        if (step.sent >= (step.times ?? 1)) list.shift();
      } else if (step.kind === "fail") {
        const spec = step.result as { code?: number; message: string };
        send({
          id: frame.id,
          error: { code: spec.code ?? -32000, message: spec.message },
        });
        list.shift();
      } else {
        send({ id: frame.id, result: step.result });
        list.shift();
      }
      if (list.length === 0) waiting.delete(method);
      drainAfter(method);
      return;
    }
    // Response to a server-initiated request.
    if (frame.id !== undefined) {
      dump.serverRequestResponses.push({
        id: frame.id,
        result: frame.result,
        error: frame.error,
      });
      flush();
      // Release notifications gated on this reverse request being answered.
      drainAfter(`serverRequest:${String(frame.id)}`);
    }
  };

  let buffer = "";
  const processBuffer = () => {
    let index: number;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handleLine(line);
    }
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    processBuffer();
  });

  return dump;
}

if (import.meta.main) {
  const script = JSON.parse(process.argv[2] ?? "[]") as ScriptStep[];
  const dumpPath = process.argv[3] ?? "/tmp/fake-app-server-dump.json";
  runFakeAppServer(script, dumpPath);
}

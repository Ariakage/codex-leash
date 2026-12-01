/**
 * Scripted fake codex app-server for tests.
 *
 * Protocol (verified against src/generated and the official app-server docs):
 * newline-delimited JSON-RPC 2.0 over stdio; the client sends `initialize`,
 * then the id-less `initialized` notification, then business requests.
 *
 * A script is an array of steps. Each step is one of:
 *   { kind: "respond", method, result }   — respond to the next request with `method`
 *   { kind: "overload", method, times }   — reply -32001 `times` times, then fall through
 *   { kind: "notify", after, frame }       — send the notification right after the request named `after` is answered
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
  | { kind: "overload"; method: string; times: number }
  | { kind: "notify"; after: string; frame: ServerNotification }
  | { kind: "serverRequest"; after: string; frame: ServerRequest };

interface Dump {
  frames: Array<Record<string, unknown>>;
  serverRequestResponses: Array<{ id: unknown; result?: unknown; error?: unknown }>;
}

export function runFakeAppServer(script: ScriptStep[], dumpPath: string): Dump {
  const dump: Dump = { frames: [], serverRequestResponses: [] };
  let flushed = false;
  const flush = () => {
    if (flushed) return;
    flushed = true;
    try {
      writeFileSync(dumpPath, JSON.stringify(dump));
    } catch {
      // best effort — the test will fail on a missing dump
    }
  };
  process.on("SIGTERM", () => {
    flush();
    process.exit(0);
  });
  process.stdin.on("end", () => {
    flush();
    process.exit(0);
  });

  const send = (payload: unknown) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  // Steps that must run before their scripted method can be answered.
  const waiting = new Map<
    string,
    Array<{ kind: "respond" | "overload"; result?: unknown; times?: number; sent: number }>
  >();
  const notifications = new Map<string, ServerNotification[]>();
  const serverRequests = new Map<string, ServerRequest[]>();

  for (const step of script) {
    if (step.kind === "respond") {
      const list = waiting.get(step.method) ?? [];
      list.push({ kind: "respond", result: step.result, sent: 0 });
      waiting.set(step.method, list);
    } else if (step.kind === "overload") {
      const list = waiting.get(step.method) ?? [];
      list.push({ kind: "overload", times: step.times, sent: 0 });
      waiting.set(step.method, list);
    } else if (step.kind === "notify") {
      const list = notifications.get(step.after) ?? [];
      list.push(step.frame);
      notifications.set(step.after, list);
    } else {
      const list = serverRequests.get(step.after) ?? [];
      list.push(step.frame);
      serverRequests.set(step.after, list);
    }
  }

  const drainAfter = (method: string) => {
    const notes = notifications.get(method);
    if (notes) {
      while (notes.length > 0) {
        const frame = notes.shift()!;
        send({ method: frame.method, params: frame.params });
      }
      notifications.delete(method);
    }
    const requests = serverRequests.get(method);
    if (requests) {
      while (requests.length > 0) {
        const frame = requests.shift()!;
        send({ method: frame.method, id: frame.id, params: frame.params });
      }
      serverRequests.delete(method);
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
    }
  };

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      handleLine(line);
    }
  });

  return dump;
}

if (import.meta.main) {
  const script = JSON.parse(process.argv[2] ?? "[]") as ScriptStep[];
  const dumpPath = process.argv[3] ?? "/tmp/fake-app-server-dump.json";
  runFakeAppServer(script, dumpPath);
}

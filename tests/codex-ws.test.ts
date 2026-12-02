import { afterEach, describe, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexClient, CodexClientError, resolveEndpoint } from "../src/codex-client.js";

interface FakeWsServer {
  url: string;
  received: Array<Record<string, unknown>>;
  stop(): Promise<void>;
}

/**
 * A minimal in-process fake app-server over WebSocket: one JSON-RPC message
 * per text frame, answering initialize and one scripted turn round trip.
 */
function startFakeWsServer(options: { unix?: string } = {}): FakeWsServer {
  const received: Array<Record<string, unknown>> = [];
  const server = Bun.serve({
    ...(options.unix ? { unix: options.unix } : { port: 0 }),
    websocket: {
      message(ws, msg) {
        const text = String(msg);
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        received.push(frame);
        const send = (payload: unknown) => ws.send(JSON.stringify(payload));
        if (frame.method === "initialize") {
          send({
            id: frame.id,
            result: {
              userAgent: "fake-ws",
              codexHome: "/tmp",
              platformFamily: "unix",
              platformOs: "macos",
            },
          });
          return;
        }
        if (frame.method === "turn/start") {
          const params = frame.params as { threadId: string };
          send({ id: frame.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
          send({
            method: "turn/completed",
            params: {
              threadId: params.threadId,
              turn: { id: "turn-1", status: "completed", items: [] },
            },
          });
          return;
        }
        send({ id: frame.id, result: {} });
      },
    },
    fetch(_req, upgrade) {
      if (upgrade.upgrade(_req)) return;
      return new Response("upgrade required", { status: 400 });
    },
  });
  return {
    url: options.unix ? `unix://${options.unix}` : `ws://127.0.0.1:${server.port}`,
    received,
    stop: async () => {
      server.stop(true);
      if (options.unix) {
        try { unlinkSync(options.unix); } catch { /* already gone */ }
        const dir = options.unix.replace(/\/[^/]+$/, "");
        await (await import("node:fs/promises")).rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

const clients: CodexClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
});

describe("endpoint resolution", () => {
  test("empty and stdio resolve to a spawned child", () => {
    const saved = process.env.CODEX_ENDPOINT;
    delete process.env.CODEX_ENDPOINT;
    expect(resolveEndpoint().kind).toBe("stdio");
    expect(resolveEndpoint("stdio").kind).toBe("stdio");
    if (saved === undefined) delete process.env.CODEX_ENDPOINT;
    else process.env.CODEX_ENDPOINT = saved;
  });

  test("unix:// maps to Bun's ws+unix scheme and ws:// passes through", () => {
    expect(resolveEndpoint("unix:///tmp/sock")).toEqual({
      kind: "websocket",
      url: "ws+unix:///tmp/sock",
    });
    expect(resolveEndpoint("ws://127.0.0.1:4500")).toEqual({
      kind: "websocket",
      url: "ws://127.0.0.1:4500",
    });
  });

  test("bare unix:// maps to the default control socket", () => {
    const savedHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = "/custom/codex-home";
    expect(resolveEndpoint("unix://")).toEqual({
      kind: "websocket",
      url: "ws+unix:///custom/codex-home/app-server-control/app-server-control.sock",
    });
    if (savedHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = savedHome;
  });

  test("CODEX_ENDPOINT is honored when no explicit endpoint is given", () => {
    const saved = process.env.CODEX_ENDPOINT;
    process.env.CODEX_ENDPOINT = "ws://127.0.0.1:9999";
    expect(resolveEndpoint()).toEqual({ kind: "websocket", url: "ws://127.0.0.1:9999" });
    if (saved === undefined) delete process.env.CODEX_ENDPOINT;
    else process.env.CODEX_ENDPOINT = saved;
  });

  test("an unsupported endpoint fails fast with a clear error", () => {
    let caught: unknown;
    try {
      resolveEndpoint("grpc://nowhere");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodexClientError);
    expect(String((caught as Error).message)).toContain("unsupported CODEX_ENDPOINT");
  });
});

describe("codex-client over WebSocket", () => {
  test("connects, initializes, and completes a turn over ws://", async () => {
    const fake = startFakeWsServer();
    const client = new CodexClient({ endpoint: fake.url, requestTimeoutMs: 5_000 });
    clients.push(client);
    await client.start();
    const response = await client.initialize();
    expect(response.userAgent).toBe("fake-ws");
    const turn = await client.sendTurn({
      threadId: "thread-1",
      input: [{ type: "text", text: "hi", text_elements: [] }],
    });
    expect(turn.status).toBe("completed");
    await client.close();
    await fake.stop();

    const methods = fake.received.map((frame) => frame.method).filter(Boolean);
    expect(methods).toEqual(["initialize", "initialized", "turn/start"]);
  });

  test("connects over a unix domain socket endpoint", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-leash-ws-"));
    const sock = join(dir, "control.sock");
    const fake = startFakeWsServer({ unix: sock });
    const client = new CodexClient({ endpoint: `unix://${sock}`, requestTimeoutMs: 5_000 });
    clients.push(client);
    await client.start();
    const response = await client.initialize();
    expect(response.userAgent).toBe("fake-ws");
    await client.close();
    await fake.stop();
  });

  test("a silent TCP server trips the bounded open timeout", async () => {
    // Accept the TCP connection but never complete the WebSocket handshake.
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data() { /* stay silent on purpose */ },
      },
    });
    const silentPort = listener.port;
    const client = new CodexClient({
      endpoint: `ws://127.0.0.1:${silentPort}`,
      openTimeoutMs: 500,
      requestTimeoutMs: 2_000,
    });
    clients.push(client);
    const started = Date.now();
    let caught: unknown;
    try {
      await client.start();
      await client.initialize();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodexClientError);
    expect(String((caught as Error).message)).toContain("did not open within");
    expect(Date.now() - started).toBeLessThan(5_000);
    listener.stop(true);
    await client.close();
  });

  test("a server force-stopped mid-request fails the wait with the close cause", async () => {
    const fake = startFakeWsServer();
    const client = new CodexClient({ endpoint: fake.url, requestTimeoutMs: 10_000 });
    clients.push(client);
    await client.start();
    await client.initialize();
    const pending = client.request("model/list", {});
    const observed = pending.catch((error: unknown) => error);
    await fake.stop();
    const error = (await observed) as CodexClientError;
    expect(error).toBeInstanceOf(CodexClientError);
    expect(String(error.message)).toMatch(/closed unexpectedly|not writable/);
  });

  test("an unreachable ws endpoint rejects promptly with a clear error", async () => {
    // Port 1 on localhost is reliably closed.
    const client = new CodexClient({
      endpoint: "ws://127.0.0.1:1",
      handshakeTimeoutMs: 5_000,
      requestTimeoutMs: 2_000,
    });
    clients.push(client);
    const started = Date.now();
    let caught: unknown;
    try {
      await client.start();
      await client.initialize();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CodexClientError);
    expect(String((caught as Error).message)).toContain("cannot reach endpoint");
    // Fast failure — no hang, bounded well under the handshake timeout.
    expect(Date.now() - started).toBeLessThan(10_000);
    await client.close();
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { ThreadStore, defaultThreadStorePath, threadKey } from "../src/thread-store.js";

const scratchPaths: string[] = [];

async function tempStorePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "thread-store-"));
  const path = join(dir, "threads.json");
  scratchPaths.push(dir);
  return path;
}

afterEach(async () => {
  for (const path of scratchPaths.splice(0)) {
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
});

describe("thread key", () => {
  test("normalizes the cwd: trailing slash and relative paths collapse to one key", () => {
    const a = threadKey("/tmp/project/", "auth");
    const b = threadKey("/tmp/project", "auth");
    expect(a).toBe(b);
    expect(a.startsWith("/tmp/project::")).toBe(true);
  });

  test("different feature tags map to different keys", () => {
    expect(threadKey("/tmp/project", "auth")).not.toBe(threadKey("/tmp/project", "tests"));
  });
});

describe("default store path", () => {
  test("pins to the documented cache location and honors the env override", () => {
    const saved = process.env.CODEX_LEASH_THREADS_PATH;
    delete process.env.CODEX_LEASH_THREADS_PATH;
    expect(defaultThreadStorePath()).toBe(
      join(homedir(), ".cache", "codex-leash", "threads.json"),
    );
    process.env.CODEX_LEASH_THREADS_PATH = "/tmp/custom-threads.json";
    expect(defaultThreadStorePath()).toBe("/tmp/custom-threads.json");
    if (saved === undefined) delete process.env.CODEX_LEASH_THREADS_PATH;
    else process.env.CODEX_LEASH_THREADS_PATH = saved;
  });
});

describe("thread store", () => {
  test("persists and reloads records", async () => {
    const path = await tempStorePath();
    const store = new ThreadStore(path);
    store.set("/tmp/project", "auth", "thread-1");
    store.recordTurn("/tmp/project", "auth");
    await store.persist();

    const reloaded = new ThreadStore(path);
    const record = reloaded.get("/tmp/project", "auth");
    expect(record?.threadId).toBe("thread-1");
    expect(record?.turnCount).toBe(1);
    expect(typeof record?.createdAt).toBe("string");
  });

  test("an update replaces the thread id but keeps history", async () => {
    const path = await tempStorePath();
    const store = new ThreadStore(path);
    store.set("/tmp/project", "auth", "thread-1");
    store.recordTurn("/tmp/project", "auth");
    store.recordTurn("/tmp/project", "auth");
    const updated = store.set("/tmp/project", "auth", "thread-2");
    await store.persist();

    expect(updated.turnCount).toBe(2);
    const reloaded = new ThreadStore(path);
    expect(reloaded.get("/tmp/project", "auth")?.threadId).toBe("thread-2");
    expect(reloaded.get("/tmp/project", "auth")?.turnCount).toBe(2);
  });

  test("delete reports whether a record existed", async () => {
    const path = await tempStorePath();
    const store = new ThreadStore(path);
    store.set("/tmp/project", "auth", "thread-1");
    await store.persist();

    expect(store.delete("/tmp/project", "auth")).toBe(true);
    expect(store.delete("/tmp/project", "auth")).toBe(false);
    expect(store.get("/tmp/project", "auth")).toBeUndefined();
    await store.persist();

    const reloaded = new ThreadStore(path);
    expect(reloaded.get("/tmp/project", "auth")).toBeUndefined();
  });

  test("orphan cleanup drops malformed entries at load", async () => {
    const path = await tempStorePath();
    writeFileSync(
      path,
      JSON.stringify({
        "/tmp/ok::auth": { threadId: "thread-1", createdAt: "now", lastUsedAt: "now", turnCount: 0 },
        "/tmp/bad::auth": { threadId: 42 },
        "not-an-object": "garbage",
      }),
    );
    const store = new ThreadStore(path);
    expect(store.get("/tmp/ok", "auth")?.threadId).toBe("thread-1");
    expect(store.get("/tmp/bad", "auth")).toBeUndefined();
  });

  test("a missing or corrupt store file starts empty", async () => {
    const store = new ThreadStore(join(tmpdir(), "definitely-missing-threads.json"));
    expect(store.get("/tmp/project", "auth")).toBeUndefined();
    const scratchPath = await tempStorePath();
    const corrupt = join(scratchPath, "..", "corrupt.json");
    writeFileSync(corrupt, "{not json");
    const corruptStore = new ThreadStore(corrupt);
    expect(corruptStore.get("/tmp/project", "auth")).toBeUndefined();
  });

  test("persist writes a readable JSON file", async () => {
    const path = await tempStorePath();
    const store = new ThreadStore(path);
    store.set("/tmp/project", "auth", "thread-1");
    await store.persist();
    expect(existsSync(path)).toBe(true);
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(Object.keys(raw)).toEqual(["/tmp/project::auth"]);
  });
});

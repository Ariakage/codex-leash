import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface ThreadRecord {
  threadId: string;
  createdAt: string;
  lastUsedAt: string;
  turnCount: number;
}

/**
 * Default store location; overridable for tests and smoke runs. The store is
 * single-process by design: persist rewrites the whole file, so two bridge
 * processes sharing this path would clobber each other (last write wins).
 */
export function defaultThreadStorePath(): string {
  return process.env.CODEX_LEASH_THREADS_PATH
    ?? join(homedir(), ".cache", "codex-leash", "threads.json");
}

/** Stable key: the cwd normalized to an absolute path plus the feature tag. */
export function threadKey(cwd: string, featureTag: string): string {
  return `${resolve(cwd)}::${featureTag}`;
}

function isThreadRecord(value: unknown): value is ThreadRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.threadId === "string" &&
    typeof record.createdAt === "string" &&
    typeof record.lastUsedAt === "string" &&
    typeof record.turnCount === "number"
  );
}

function loadRecords(path: string): Map<string, ThreadRecord> {
  const records = new Map<string, ThreadRecord>();
  if (!existsSync(path)) return records;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // An unreadable store starts empty rather than taking the bridge down.
    return records;
  }
  if (typeof parsed !== "object" || parsed === null) return records;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    // Orphan cleanup: malformed entries are dropped at load.
    if (isThreadRecord(value)) records.set(key, value);
  }
  return records;
}

export class ThreadStore {
  private readonly records: Map<string, ThreadRecord>;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(readonly path: string) {
    this.records = loadRecords(path);
  }

  get(cwd: string, featureTag: string): ThreadRecord | undefined {
    return this.records.get(threadKey(cwd, featureTag));
  }

  /** Create or replace the mapping for a key. */
  set(cwd: string, featureTag: string, threadId: string): ThreadRecord {
    const key = threadKey(cwd, featureTag);
    const existing = this.records.get(key);
    const now = new Date().toISOString();
    const record: ThreadRecord = existing
      ? { ...existing, threadId, lastUsedAt: now }
      : { threadId, createdAt: now, lastUsedAt: now, turnCount: 0 };
    this.records.set(key, record);
    void this.persist();
    return record;
  }

  /** Count a completed turn against the key. */
  recordTurn(cwd: string, featureTag: string): void {
    const key = threadKey(cwd, featureTag);
    const existing = this.records.get(key);
    if (!existing) return;
    this.records.set(key, {
      ...existing,
      lastUsedAt: new Date().toISOString(),
      turnCount: existing.turnCount + 1,
    });
    void this.persist();
  }

  /** Remove the mapping; returns whether a record existed. */
  delete(cwd: string, featureTag: string): boolean {
    const removed = this.records.delete(threadKey(cwd, featureTag));
    if (removed) void this.persist();
    return removed;
  }

  /**
   * Persist atomically, serialized through a promise chain so concurrent
   * mutations never interleave writes. Failures surface on stderr — a failed
   * persist must not take down in-flight work.
   */
  persist(): Promise<void> {
    this.writeChain = this.writeChain.then(async () => {
      try {
        const payload: Record<string, ThreadRecord> = {};
        for (const [key, record] of this.records) payload[key] = record;
        mkdirSync(dirname(this.path), { recursive: true });
        const temp = `${this.path}.tmp`;
        writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`);
        renameSync(temp, this.path);
      } catch (error) {
        process.stderr.write(`[codex-leash] thread store persist failed: ${String(error)}\n`);
      }
    });
    return this.writeChain;
  }
}

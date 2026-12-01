export type PendingSyncOp = {
  id: string;
  kind: string;
  payload: unknown;
  queuedAt: number;
};

const STORAGE_KEY = "stellarcred.holder.offline-queue.v1";

function safeStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readQueue(): PendingSyncOp[] {
  const store = safeStorage();
  if (!store) return [];
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (op): op is PendingSyncOp =>
        op &&
        typeof op.id === "string" &&
        typeof op.kind === "string" &&
        typeof op.queuedAt === "number",
    );
  } catch {
    return [];
  }
}

function writeQueue(ops: PendingSyncOp[]): void {
  const store = safeStorage();
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(ops));
  } catch {
    // Quota or private mode — drop silently; the queue is best-effort.
  }
}

export function enqueueSyncOp(op: Omit<PendingSyncOp, "queuedAt">): PendingSyncOp[] {
  const next: PendingSyncOp = { ...op, queuedAt: Date.now() };
  const queue = readQueue();
  const deduped = queue.filter((existing) => existing.id !== op.id);
  deduped.push(next);
  writeQueue(deduped);
  return deduped;
}

export function clearSyncQueue(): void {
  writeQueue([]);
}

export async function reconcileSyncQueue(
  apply: (op: PendingSyncOp) => Promise<void>,
): Promise<{ applied: number; failed: PendingSyncOp[] }> {
  const queue = readQueue();
  const failed: PendingSyncOp[] = [];
  let applied = 0;
  for (const op of queue) {
    try {
      await apply(op);
      applied += 1;
    } catch {
      failed.push(op);
    }
  }
  writeQueue(failed);
  return { applied, failed };
}

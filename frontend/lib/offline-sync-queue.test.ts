import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearSyncQueue,
  enqueueSyncOp,
  readQueue,
  reconcileSyncQueue,
} from "./offline-sync-queue";

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("offline-sync-queue", () => {
  it("enqueues and reads operations", () => {
    enqueueSyncOp({ id: "a", kind: "update", payload: { x: 1 } });
    enqueueSyncOp({ id: "b", kind: "remove", payload: null });
    const queue = readQueue();
    expect(queue.map((op) => op.id)).toEqual(["a", "b"]);
    expect(queue[0].queuedAt).toBeTypeOf("number");
  });

  it("dedupes by id, keeping the latest payload", () => {
    enqueueSyncOp({ id: "a", kind: "update", payload: { x: 1 } });
    enqueueSyncOp({ id: "a", kind: "update", payload: { x: 2 } });
    const queue = readQueue();
    expect(queue).toHaveLength(1);
    expect((queue[0].payload as { x: number }).x).toBe(2);
  });

  it("returns [] when storage holds junk", () => {
    window.localStorage.setItem(
      "stellarcred.holder.offline-queue.v1",
      "{not json",
    );
    expect(readQueue()).toEqual([]);
  });

  it("reconciles successes and keeps failures queued", async () => {
    enqueueSyncOp({ id: "ok", kind: "update", payload: 1 });
    enqueueSyncOp({ id: "bad", kind: "update", payload: 2 });
    const apply = vi.fn(async (op) => {
      if (op.id === "bad") throw new Error("boom");
    });
    const result = await reconcileSyncQueue(apply);
    expect(result.applied).toBe(1);
    expect(result.failed.map((op) => op.id)).toEqual(["bad"]);
    expect(readQueue().map((op) => op.id)).toEqual(["bad"]);
  });

  it("clears the queue", () => {
    enqueueSyncOp({ id: "a", kind: "update", payload: 1 });
    clearSyncQueue();
    expect(readQueue()).toEqual([]);
  });
});

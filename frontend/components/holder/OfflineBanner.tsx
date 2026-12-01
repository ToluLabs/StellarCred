"use client";

import { useEffect, useState } from "react";
import { IconCloudOff, IconRefresh } from "@tabler/icons-react";

import { useOnlineStatus } from "@/lib/hooks/useOnlineStatus";
import {
  readQueue,
  reconcileSyncQueue,
  type PendingSyncOp,
} from "@/lib/offline-sync-queue";

export type OfflineBannerProps = {
  applyOp?: (op: PendingSyncOp) => Promise<void>;
};

export function OfflineBanner({ applyOp }: OfflineBannerProps) {
  const online = useOnlineStatus();
  const [pending, setPending] = useState<number>(0);
  const [reconciling, setReconciling] = useState<boolean>(false);

  useEffect(() => {
    setPending(readQueue().length);
  }, [online]);

  useEffect(() => {
    if (!online || !applyOp) return;
    const queue = readQueue();
    if (queue.length === 0) return;
    let cancelled = false;
    setReconciling(true);
    reconcileSyncQueue(applyOp)
      .then((result) => {
        if (cancelled) return;
        setPending(result.failed.length);
      })
      .finally(() => {
        if (!cancelled) setReconciling(false);
      });
    return () => {
      cancelled = true;
    };
  }, [online, applyOp]);

  if (online && pending === 0) return null;

  const isOffline = !online;
  const message = isOffline
    ? "You are offline. Changes will be saved locally and synced when you reconnect."
    : reconciling
      ? `Reconnected. Syncing ${pending} pending change${pending === 1 ? "" : "s"}…`
      : `Reconnected. ${pending} change${pending === 1 ? "" : "s"} pending sync.`;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="offline-banner"
      className="card"
      style={{
        padding: "0.75rem 1rem",
        backgroundColor: isOffline
          ? "rgba(239, 68, 68, 0.08)"
          : "rgba(234, 179, 8, 0.08)",
        borderColor: isOffline
          ? "rgba(239, 68, 68, 0.3)"
          : "rgba(234, 179, 8, 0.3)",
        display: "flex",
        alignItems: "center",
        gap: "0.6rem",
      }}
    >
      {isOffline ? (
        <IconCloudOff
          size={18}
          style={{ color: "var(--danger)", flexShrink: 0 }}
        />
      ) : (
        <IconRefresh
          size={18}
          style={{ color: "var(--warn)", flexShrink: 0 }}
        />
      )}
      <span>{message}</span>
    </div>
  );
}

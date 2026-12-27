// Relative labels for credential activity timestamps, e.g. "just now",
// "5m ago", "2h ago", "3d ago". Plain arithmetic, no date library.

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Format `timestampMs` relative to `nowMs`.
 *
 * Under 5 seconds old reads "just now". After that the largest whole
 * unit wins: seconds under a minute, minutes under an hour, hours
 * under a day, then days. Future or invalid timestamps fall back to
 * "just now" so a clock skew never renders a negative age.
 */
export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffMs = nowMs - timestampMs;
  if (!Number.isFinite(diffMs) || diffMs < 5 * SECOND_MS) return "just now";
  if (diffMs < MINUTE_MS) return `${Math.floor(diffMs / SECOND_MS)}s ago`;
  if (diffMs < HOUR_MS) return `${Math.floor(diffMs / MINUTE_MS)}m ago`;
  if (diffMs < DAY_MS) return `${Math.floor(diffMs / HOUR_MS)}h ago`;
  return `${Math.floor(diffMs / DAY_MS)}d ago`;
}

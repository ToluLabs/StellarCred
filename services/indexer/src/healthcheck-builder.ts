/**
 * healthcheck-builder.ts — Pure helper for constructing standardized JSON
 * healthcheck payloads for the indexer service.
 */

export type HealthcheckStatus = "ok" | "degraded";

export interface HealthcheckCheckResult {
  healthy: boolean;
  message?: string;
}

export interface HealthcheckPayload {
  status: HealthcheckStatus;
  uptimeSeconds: number;
  timestamp: string;
  checks?: Record<string, HealthcheckCheckResult>;
}

export interface BuildHealthcheckOptions {
  /** Process uptime in seconds; clamped to >= 0. */
  uptimeSeconds: number;
  /** Optional reference timestamp; defaults to `new Date()`. */
  now?: Date;
  /** Optional map of named subsystem check results. */
  checks?: Record<string, HealthcheckCheckResult>;
}

/**
 * Construct a standardized healthcheck response payload.
 * Returns `"ok"` when all checks are healthy (or when no checks are provided)
 * and `"degraded"` if any check reports `healthy: false`.
 */
export function buildHealthcheckResponse(
  options: BuildHealthcheckOptions,
): HealthcheckPayload {
  const { uptimeSeconds, now = new Date(), checks } = options;

  const safeUptime = Number.isFinite(uptimeSeconds) && uptimeSeconds > 0
    ? uptimeSeconds
    : 0;

  const isValidDate = now instanceof Date && !Number.isNaN(now.getTime());
  const timestamp = (isValidDate ? now : new Date()).toISOString();

  const hasUnhealthyCheck =
    checks !== undefined &&
    Object.values(checks).some((check) => !check.healthy);

  const payload: HealthcheckPayload = {
    status: hasUnhealthyCheck ? "degraded" : "ok",
    uptimeSeconds: safeUptime,
    timestamp,
  };

  if (checks !== undefined) {
    payload.checks = checks;
  }

  return payload;
}

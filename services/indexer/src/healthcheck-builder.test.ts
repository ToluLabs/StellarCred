import { buildHealthcheckResponse } from "./healthcheck-builder";

const ISO_8601_UTC_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe("buildHealthcheckResponse", () => {
  it("returns ok when all checks pass", () => {
    const now = new Date("2026-12-21T10:00:00.000Z");
    const result = buildHealthcheckResponse({
      uptimeSeconds: 120.5,
      now,
      checks: {
        database: { healthy: true },
        horizon: { healthy: true, message: "synced" },
      },
    });

    expect(result).toEqual({
      status: "ok",
      uptimeSeconds: 120.5,
      timestamp: "2026-12-21T10:00:00.000Z",
      checks: {
        database: { healthy: true },
        horizon: { healthy: true, message: "synced" },
      },
    });
    expect(result.timestamp).toMatch(ISO_8601_UTC_REGEX);
  });

  it("returns degraded when any check reports unhealthy", () => {
    const now = new Date("2026-12-21T10:05:00.000Z");
    const result = buildHealthcheckResponse({
      uptimeSeconds: 45,
      now,
      checks: {
        database: { healthy: true },
        horizon: { healthy: false, message: "timeout" },
      },
    });

    expect(result.status).toBe("degraded");
    expect(result.uptimeSeconds).toBe(45);
    expect(result.timestamp).toBe("2026-12-21T10:05:00.000Z");
    expect(result.checks?.horizon.healthy).toBe(false);
  });

  it("returns ok when checks map is empty or omitted", () => {
    const emptyChecks = buildHealthcheckResponse({
      uptimeSeconds: 10,
      checks: {},
    });
    expect(emptyChecks.status).toBe("ok");
    expect(emptyChecks.checks).toEqual({});
    expect(emptyChecks.timestamp).toMatch(ISO_8601_UTC_REGEX);

    const omittedChecks = buildHealthcheckResponse({
      uptimeSeconds: 10,
    });
    expect(omittedChecks.status).toBe("ok");
    expect(omittedChecks.checks).toBeUndefined();
    expect(omittedChecks.timestamp).toMatch(ISO_8601_UTC_REGEX);
  });

  it("clamps negative or non-finite uptimeSeconds to 0", () => {
    expect(buildHealthcheckResponse({ uptimeSeconds: -5 }).uptimeSeconds).toBe(0);
    expect(buildHealthcheckResponse({ uptimeSeconds: Number.NaN }).uptimeSeconds).toBe(0);
    expect(
      buildHealthcheckResponse({ uptimeSeconds: Number.POSITIVE_INFINITY }).uptimeSeconds,
    ).toBe(0);
  });
});

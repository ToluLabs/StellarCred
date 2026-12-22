import { describe, expect, it } from "vitest";
import { formatRelativeTime } from "./relative-time";

const NOW = 1_800_000_000_000;
const SEC = 1_000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("formatRelativeTime", () => {
  it("reads just now for the current moment and under 5 seconds", () => {
    expect(formatRelativeTime(NOW, NOW)).toBe("just now");
    expect(formatRelativeTime(NOW - 4_999, NOW)).toBe("just now");
  });

  it("formats whole seconds under a minute", () => {
    expect(formatRelativeTime(NOW - 5 * SEC, NOW)).toBe("5s ago");
    expect(formatRelativeTime(NOW - 59 * SEC, NOW)).toBe("59s ago");
  });

  it("formats whole minutes under an hour", () => {
    expect(formatRelativeTime(NOW - MIN, NOW)).toBe("1m ago");
    expect(formatRelativeTime(NOW - 5 * MIN - 30 * SEC, NOW)).toBe("5m ago");
    expect(formatRelativeTime(NOW - 59 * MIN, NOW)).toBe("59m ago");
  });

  it("formats whole hours under a day", () => {
    expect(formatRelativeTime(NOW - HOUR, NOW)).toBe("1h ago");
    expect(formatRelativeTime(NOW - 2 * HOUR - 59 * MIN, NOW)).toBe("2h ago");
    expect(formatRelativeTime(NOW - 23 * HOUR, NOW)).toBe("23h ago");
  });

  it("formats whole days from a day onwards", () => {
    expect(formatRelativeTime(NOW - DAY, NOW)).toBe("1d ago");
    expect(formatRelativeTime(NOW - 3 * DAY - 12 * HOUR, NOW)).toBe("3d ago");
    expect(formatRelativeTime(NOW - 365 * DAY, NOW)).toBe("365d ago");
  });

  it("falls back to just now for future and invalid timestamps", () => {
    expect(formatRelativeTime(NOW + SEC, NOW)).toBe("just now");
    expect(formatRelativeTime(NOW + 30 * DAY, NOW)).toBe("just now");
    expect(formatRelativeTime(Number.NaN, NOW)).toBe("just now");
  });
});

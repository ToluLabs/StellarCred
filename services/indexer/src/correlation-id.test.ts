/**
 * correlation-id.test.ts — request correlation id resolution (#1450).
 *
 * Verifies that:
 *   - a well-formed inbound `x-request-id` is passed through unchanged;
 *   - missing, malformed, too-long or multiline inbound values are replaced
 *     with a freshly generated id;
 *   - generated ids are unique across calls.
 */

import { resolveRequestId, MAX_REQUEST_ID_LENGTH } from "./correlation-id";

describe("resolveRequestId", () => {
  it("passes through a well-formed inbound id unchanged", () => {
    expect(resolveRequestId("abc_123-XYZ")).toBe("abc_123-XYZ");
    expect(resolveRequestId("0")).toBe("0");
    expect(resolveRequestId("a".repeat(MAX_REQUEST_ID_LENGTH))).toBe(
      "a".repeat(MAX_REQUEST_ID_LENGTH),
    );
  });

  it("accepts an array header value by using the first entry", () => {
    expect(resolveRequestId(["first-id", "second-id"])).toBe("first-id");
  });

  it("trims surrounding whitespace from an otherwise valid id", () => {
    expect(resolveRequestId("  valid-id  ")).toBe("valid-id");
  });

  it("generates a fallback id for a missing header", () => {
    const id = resolveRequestId(undefined);
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("rejects an empty string and generates a fallback", () => {
    const id = resolveRequestId("");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("rejects values with spaces and generates a fallback", () => {
    const id = resolveRequestId("invalid id with spaces");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("rejects multiline values (header injection guard) and generates a fallback", () => {
    const id = resolveRequestId("ok\r\nX-Injected: true");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(id).not.toContain("\r");
    expect(id).not.toContain("\n");
  });

  it("rejects values with control characters and generates a fallback", () => {
    const id = resolveRequestId("bad\u0000id");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("rejects overly long values and generates a fallback", () => {
    const id = resolveRequestId("a".repeat(MAX_REQUEST_ID_LENGTH + 1));
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("generates unique ids across repeated fallback calls", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      ids.add(resolveRequestId(undefined));
    }
    expect(ids.size).toBe(100);
  });
});

import { describe, it, expect } from "vitest";
import { serializeFilterParams, parseFilterParams, toQueryString } from "./filter-params";

// ── serializeFilterParams ─────────────────────────────────────────────────────

describe("serializeFilterParams", () => {
  it("serializes string and number values to URLSearchParams", () => {
    const params = serializeFilterParams({ status: "active", page: 2, q: "hello" });
    expect(params.get("status")).toBe("active");
    expect(params.get("page")).toBe("2");
    expect(params.get("q")).toBe("hello");
  });

  it("omits undefined values", () => {
    const params = serializeFilterParams({ status: "active", issuer: undefined });
    expect(params.has("issuer")).toBe(false);
    expect(params.get("status")).toBe("active");
  });

  it("omits null values", () => {
    const params = serializeFilterParams({ status: null, page: 1 });
    expect(params.has("status")).toBe(false);
    expect(params.get("page")).toBe("1");
  });

  it("omits empty-string values", () => {
    const params = serializeFilterParams({ q: "", status: "active" });
    expect(params.has("q")).toBe(false);
    expect(params.get("status")).toBe("active");
  });

  it("returns empty URLSearchParams for an empty state object", () => {
    const params = serializeFilterParams({});
    expect(params.toString()).toBe("");
  });

  it("returns empty URLSearchParams when all values are omitted", () => {
    const params = serializeFilterParams({ a: null, b: undefined, c: "" });
    expect(params.toString()).toBe("");
  });

  it("serializes numeric zero as the string '0'", () => {
    const params = serializeFilterParams({ count: 0 });
    // 0 is a valid number, not omitted
    expect(params.get("count")).toBe("0");
  });
});

// ── parseFilterParams ─────────────────────────────────────────────────────────

describe("parseFilterParams", () => {
  it("parses a URLSearchParams instance", () => {
    const params = new URLSearchParams("status=active&page=3");
    const result = parseFilterParams(params, { numericKeys: ["page"] });
    expect(result.status).toBe("active");
    expect(result.page).toBe(3);
  });

  it("parses a raw query string without a leading ?", () => {
    const result = parseFilterParams("status=active&page=2", { numericKeys: ["page"] });
    expect(result.status).toBe("active");
    expect(result.page).toBe(2);
  });

  it("parses a raw query string with a leading ?", () => {
    const result = parseFilterParams("?status=pending&page=1", { numericKeys: ["page"] });
    expect(result.status).toBe("pending");
    expect(result.page).toBe(1);
  });

  it("parses a plain Record<string, string>", () => {
    const result = parseFilterParams({ status: "active", page: "5" }, { numericKeys: ["page"] });
    expect(result.status).toBe("active");
    expect(result.page).toBe(5);
  });

  it("trims whitespace from string values", () => {
    const params = new URLSearchParams("q=  hello world  &status= active ");
    const result = parseFilterParams(params);
    expect(result.q).toBe("hello world");
    expect(result.status).toBe("active");
  });

  it("treats whitespace-only values as absent, applying defaults", () => {
    const params = new URLSearchParams("q=   &page=2");
    const result = parseFilterParams(params, {
      numericKeys: ["page"],
      defaults: { q: "default-query", page: undefined },
    });
    expect(result.q).toBe("default-query");
    expect(result.page).toBe(2);
  });

  it("applies defaults for absent keys", () => {
    const result = parseFilterParams("status=active", {
      numericKeys: ["page"],
      defaults: { page: 1, status: undefined },
    });
    expect(result.status).toBe("active");
    expect(result.page).toBe(1);
  });

  it("falls back to default for a non-numeric page value", () => {
    const result = parseFilterParams("page=abc", {
      numericKeys: ["page"],
      defaults: { page: 1 },
    });
    expect(result.page).toBe(1);
  });

  it("falls back to default for a non-integer page value", () => {
    const result = parseFilterParams("page=2.5", {
      numericKeys: ["page"],
      defaults: { page: 1 },
    });
    expect(result.page).toBe(1);
  });

  it("falls back to default for a zero page value", () => {
    const result = parseFilterParams("page=0", {
      numericKeys: ["page"],
      defaults: { page: 1 },
    });
    expect(result.page).toBe(1);
  });

  it("falls back to default for a negative page value", () => {
    const result = parseFilterParams("page=-5", {
      numericKeys: ["page"],
      defaults: { page: 1 },
    });
    expect(result.page).toBe(1);
  });

  it("drops an invalid numeric key when no default is provided", () => {
    const result = parseFilterParams("page=bad", { numericKeys: ["page"] });
    expect(result.page).toBeUndefined();
  });

  it("returns an empty object for an empty input with no defaults", () => {
    expect(parseFilterParams("")).toEqual({});
    expect(parseFilterParams(new URLSearchParams())).toEqual({});
    expect(parseFilterParams({})).toEqual({});
  });

  it("returns only defaults when input is empty", () => {
    const result = parseFilterParams("", {
      numericKeys: ["page"],
      defaults: { page: 1, status: "active" },
    });
    expect(result).toEqual({ page: 1, status: "active" });
  });
});

// ── round-trip ────────────────────────────────────────────────────────────────

describe("round-trip: serializeFilterParams → parseFilterParams", () => {
  it("round-trips a full filter state without data loss", () => {
    const original = { status: "active", issuer: "GABC", page: 3, q: "test" };
    const params = serializeFilterParams(original);
    const restored = parseFilterParams(params, { numericKeys: ["page"] });
    expect(restored).toEqual(original);
  });

  it("round-trips a state with omitted fields (undefined/null/empty)", () => {
    const original = { status: "active", issuer: undefined, q: null, page: 2 };
    const params = serializeFilterParams(original);
    const restored = parseFilterParams(params, { numericKeys: ["page"] });
    // issuer, q were omitted during serialization so they won't appear after parsing
    expect(restored).toEqual({ status: "active", page: 2 });
  });

  it("round-trips an empty state to an empty object", () => {
    const params = serializeFilterParams({});
    const restored = parseFilterParams(params);
    expect(restored).toEqual({});
  });
});

// ── toQueryString ─────────────────────────────────────────────────────────────

describe("toQueryString", () => {
  it("returns a string beginning with ? for a non-empty state", () => {
    const qs = toQueryString({ status: "active", page: 2 });
    expect(qs.startsWith("?")).toBe(true);
    expect(qs).toContain("status=active");
    expect(qs).toContain("page=2");
  });

  it("returns an empty string for an empty state", () => {
    expect(toQueryString({})).toBe("");
  });

  it("returns an empty string when all values are omitted", () => {
    expect(toQueryString({ a: null, b: undefined, c: "" })).toBe("");
  });

  it("produces a query string parseable back to the original values", () => {
    const state = { status: "pending", page: 4, q: "hello" };
    const qs = toQueryString(state);
    const restored = parseFilterParams(qs, { numericKeys: ["page"] });
    expect(restored).toEqual(state);
  });
});

// ── malformed / edge-case inputs ──────────────────────────────────────────────

describe("parseFilterParams — malformed and edge-case inputs", () => {
  it("handles repeated keys by using the last value", () => {
    // URLSearchParams.get() returns the first; we iterate entries() so last write wins
    const params = new URLSearchParams("status=active&status=inactive");
    const result = parseFilterParams(params);
    // URLSearchParams preserves both; our loop last-write-wins gives "inactive"
    expect(result.status).toBe("inactive");
  });

  it("handles Infinity as an invalid numeric value, applying default", () => {
    const result = parseFilterParams("page=Infinity", {
      numericKeys: ["page"],
      defaults: { page: 1 },
    });
    expect(result.page).toBe(1);
  });

  it("handles NaN string as an invalid numeric value, applying default", () => {
    const result = parseFilterParams("page=NaN", {
      numericKeys: ["page"],
      defaults: { page: 1 },
    });
    expect(result.page).toBe(1);
  });

  it("handles a key with no value as an empty string, applying default", () => {
    const result = parseFilterParams("status=&page=2", {
      numericKeys: ["page"],
      defaults: { status: "all", page: undefined },
    });
    expect(result.status).toBe("all");
    expect(result.page).toBe(2);
  });
});

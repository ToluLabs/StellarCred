import {
  DEFAULT_LIMIT,
  DEFAULT_OFFSET,
  DEFAULT_MAX_LIMIT,
  parsePagination,
  parsePaginationParams,
} from "./pagination";

describe("parsePagination", () => {
  it("uses the default limit and offset when parameters are missing", () => {
    expect(parsePagination({})).toEqual({ limit: DEFAULT_LIMIT, offset: DEFAULT_OFFSET });
    expect(parsePagination(undefined)).toEqual({
      limit: 20,
      offset: 0,
    });
    expect(parsePagination(null)).toEqual({ limit: 20, offset: 0 });
  });

  it("accepts custom valid limits and offsets", () => {
    expect(parsePagination({ limit: "50", offset: "25" })).toEqual({
      limit: 50,
      offset: 25,
    });
    expect(parsePagination(new URLSearchParams("limit=5&offset=10"))).toEqual({
      limit: 5,
      offset: 10,
    });
  });

  it("caps limits at the default upper bound", () => {
    expect(DEFAULT_MAX_LIMIT).toBe(100);
    expect(parsePagination({ limit: "9999" })).toEqual({ limit: 100, offset: 0 });
    expect(parsePagination({ limit: "101" })).toEqual({ limit: 100, offset: 0 });
    expect(parsePagination({ limit: "100" })).toEqual({ limit: 100, offset: 0 });
  });

  it("honors a configurable maxLimit", () => {
    expect(parsePagination({ limit: "80" }, { maxLimit: 50 })).toEqual({
      limit: 50,
      offset: 0,
    });
    expect(parsePagination({ limit: "30" }, { maxLimit: 50 })).toEqual({
      limit: 30,
      offset: 0,
    });
  });

  it("caps the configured default limit at maxLimit", () => {
    expect(parsePagination({}, { defaultLimit: 80, maxLimit: 50 })).toEqual({
      limit: 50,
      offset: 0,
    });
  });

  it("supports custom default limit and offset", () => {
    expect(parsePagination({}, { defaultLimit: 10, defaultOffset: 5 })).toEqual({
      limit: 10,
      offset: 5,
    });
  });

  it("falls back to safe defaults for invalid limit strings", () => {
    for (const limit of ["abc", "NaN", "", "   ", "1.5", "-5", "10abc", "Infinity"]) {
      expect(parsePagination({ limit })).toEqual({ limit: 20, offset: 0 });
    }
  });

  it("falls back to safe defaults for zero, negative, and non-numeric limits", () => {
    expect(parsePagination({ limit: "0" })).toEqual({ limit: 20, offset: 0 });
    expect(parsePagination({ limit: -10 })).toEqual({ limit: 20, offset: 0 });
    expect(parsePagination({ limit: Number.NaN })).toEqual({ limit: 20, offset: 0 });
    expect(parsePagination({ limit: Number.POSITIVE_INFINITY })).toEqual({
      limit: 20,
      offset: 0,
    });
  });

  it("falls back to zero for invalid offsets", () => {
    for (const offset of ["abc", "", "-1", "1.5", "5abc", Number.NaN]) {
      expect(parsePagination({ offset })).toEqual({ limit: 20, offset: 0 });
    }
  });

  it("trims whitespace and accepts integer numbers", () => {
    expect(parsePagination({ limit: " 15 ", offset: " 40 " })).toEqual({
      limit: 15,
      offset: 40,
    });
    expect(parsePagination({ limit: 12, offset: 0 })).toEqual({
      limit: 12,
      offset: 0,
    });
  });

  it("uses the first value when a query parameter is repeated", () => {
    expect(parsePagination({ limit: ["30", "60"], offset: ["5", "9"] })).toEqual({
      limit: 30,
      offset: 5,
    });
  });

  it("treats unsafe integers as invalid and falls back to defaults", () => {
    expect(parsePagination({ limit: "999999999999999999999999" })).toEqual({
      limit: 20,
      offset: 0,
    });
    expect(parsePagination({ offset: "999999999999999999999999" })).toEqual({
      limit: 20,
      offset: 0,
    });
  });

  it("exports parsePaginationParams as an alias", () => {
    expect(parsePaginationParams).toBe(parsePagination);
  });
});

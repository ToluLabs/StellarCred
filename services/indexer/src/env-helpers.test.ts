import { parseBoolEnv, parseIntEnv, parseListEnv } from "./env-helpers";

describe("env-helpers", () => {
  describe("parseIntEnv", () => {
    it("returns fallback when undefined or empty", () => {
      expect(parseIntEnv(undefined, 42)).toBe(42);
      expect(parseIntEnv("", 42)).toBe(42);
      expect(parseIntEnv("   ", 42)).toBe(42);
    });

    it("parses valid positive, zero, and negative integers", () => {
      expect(parseIntEnv("0", 10)).toBe(0);
      expect(parseIntEnv("8080", 3000)).toBe(8080);
      expect(parseIntEnv("  -5  ", 1)).toBe(-5);
    });

    it("throws a descriptive error on non-integer input", () => {
      expect(() => parseIntEnv("abc", 10)).toThrow(/Invalid integer/);
      expect(() => parseIntEnv("3.14", 10)).toThrow(/Invalid integer/);
      expect(() => parseIntEnv("12px", 10)).toThrow(/Invalid integer/);
      expect(() => parseIntEnv("NaN", 10)).toThrow(/Invalid integer/);
      expect(() => parseIntEnv("Infinity", 10)).toThrow(/Invalid integer/);
    });
  });

  describe("parseBoolEnv", () => {
    it("returns fallback when undefined or empty", () => {
      expect(parseBoolEnv(undefined, true)).toBe(true);
      expect(parseBoolEnv(undefined, false)).toBe(false);
      expect(parseBoolEnv("", true)).toBe(true);
      expect(parseBoolEnv("  ", false)).toBe(false);
    });

    it("parses truthy and falsy values case-insensitively", () => {
      expect(parseBoolEnv("true", false)).toBe(true);
      expect(parseBoolEnv("TRUE", false)).toBe(true);
      expect(parseBoolEnv(" True ", false)).toBe(true);
      expect(parseBoolEnv("1", false)).toBe(true);

      expect(parseBoolEnv("false", true)).toBe(false);
      expect(parseBoolEnv("FALSE", true)).toBe(false);
      expect(parseBoolEnv(" False ", true)).toBe(false);
      expect(parseBoolEnv("0", true)).toBe(false);
    });

    it("throws a descriptive error on invalid input", () => {
      expect(() => parseBoolEnv("yes", false)).toThrow(/Invalid boolean/);
      expect(() => parseBoolEnv("no", true)).toThrow(/Invalid boolean/);
      expect(() => parseBoolEnv("2", false)).toThrow(/Invalid boolean/);
    });
  });

  describe("parseListEnv", () => {
    it("returns an empty array when undefined or empty", () => {
      expect(parseListEnv(undefined)).toEqual([]);
      expect(parseListEnv("")).toEqual([]);
      expect(parseListEnv("   ")).toEqual([]);
      expect(parseListEnv(", , ,")).toEqual([]);
    });

    it("splits, trims, and drops empty entries", () => {
      expect(parseListEnv("a,b,c")).toEqual(["a", "b", "c"]);
      expect(parseListEnv("  foo , , bar,  baz  ,")).toEqual(["foo", "bar", "baz"]);
      expect(parseListEnv("single")).toEqual(["single"]);
    });
  });
});

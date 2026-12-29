import { describe, it, expect } from "vitest";
import { truncateAddress } from "./truncate-address";

const STELLAR_PUBLIC_KEY =
  "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

describe("truncateAddress", () => {
  it("truncates a standard 56-character Stellar public key with default lengths", () => {
    expect(STELLAR_PUBLIC_KEY).toHaveLength(56);
    expect(truncateAddress(STELLAR_PUBLIC_KEY)).toBe("GAAZI4...CWN7");
  });

  it("returns short strings unchanged when length is less than or equal to startChars + endChars + 3", () => {
    expect(truncateAddress("GABC")).toBe("GABC");
    expect(truncateAddress("123456789012")).toBe("123456789012");
    expect(truncateAddress("1234567890123")).toBe("1234567890123");
  });

  it("truncates strings whose length exceeds startChars + endChars + 3 by one", () => {
    expect(truncateAddress("12345678901234")).toBe("123456...1234");
  });

  it("supports custom startChars and endChars lengths", () => {
    expect(truncateAddress(STELLAR_PUBLIC_KEY, 4, 4)).toBe("GAAZ...CWN7");
    expect(truncateAddress(STELLAR_PUBLIC_KEY, 8, 6)).toBe("GAAZI4TC...OCCWN7");
    expect(truncateAddress("ABCDEFGHIJKLMNOP", 3, 2)).toBe("ABC...OP");
  });

  it("returns input unchanged when custom lengths cover the full string", () => {
    expect(truncateAddress("ABCDEFGHIJKLM", 5, 5)).toBe("ABCDEFGHIJKLM");
  });

  it("handles empty strings and whitespace-only strings safely", () => {
    expect(truncateAddress("")).toBe("");
    expect(truncateAddress("   ")).toBe("");
    expect(truncateAddress("\t\n  ")).toBe("");
  });

  it("trims surrounding whitespace before checking length and truncating", () => {
    expect(truncateAddress(`  ${STELLAR_PUBLIC_KEY}  `)).toBe("GAAZI4...CWN7");
    expect(truncateAddress("  SHORT  ")).toBe("SHORT");
  });

  it("handles zero or negative startChars/endChars safely", () => {
    expect(truncateAddress(STELLAR_PUBLIC_KEY, 0, 4)).toBe("...CWN7");
    expect(truncateAddress(STELLAR_PUBLIC_KEY, 6, 0)).toBe("GAAZI4...");
    expect(truncateAddress(STELLAR_PUBLIC_KEY, -2, 4)).toBe("...CWN7");
  });
});

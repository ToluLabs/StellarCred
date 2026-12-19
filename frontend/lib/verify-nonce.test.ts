import { describe, it, expect, beforeEach } from "vitest";
import {
  consumeVerifyNonce,
  isVerifyNonceConsumed,
  pruneConsumed,
  hasMinimumNonceEntropy,
  generatePresentationNonce,
  verifyAndConsumePresentationNonce,
  __clearVerifyNoncesForTesting,
} from "./verify-nonce";

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
}

beforeEach(() => {
  (globalThis as any).window = { sessionStorage: new MemStorage() };
  __clearVerifyNoncesForTesting();
});

describe("pruneConsumed", () => {
  it("keeps never-expiring entries and drops past ones", () => {
    const map = {
      a: { consumedAt: 1, expiresAt: 0 },
      b: { consumedAt: 1, expiresAt: 100 },
      c: { consumedAt: 1, expiresAt: 50 },
    };
    const out = pruneConsumed(map, 200);
    expect(Object.keys(out).sort()).toEqual(["a"]);
  });
});

describe("consumeVerifyNonce", () => {
  it("first consume succeeds, second is rejected", () => {
    expect(consumeVerifyNonce("tok_abcdefgh", 0)).toBe(true);
    expect(consumeVerifyNonce("tok_abcdefgh", 0)).toBe(false);
  });

  it("links without a jti are always reusable", () => {
    expect(consumeVerifyNonce("", 0)).toBe(true);
    expect(consumeVerifyNonce("", 0)).toBe(true);
  });

  it("an expired jti is pruned and no longer blocks", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(consumeVerifyNonce("tok_abcdefgh", now - 10, now - 20)).toBe(true);
    expect(isVerifyNonceConsumed("tok_abcdefgh", now + 100)).toBe(false);
  });
});

describe("256-bit presentation nonce entropy and replay protection (#1087)", () => {
  const STRONG_HEX =
    "9f1c4b82e7356ad024b8510ec379fa168d42e0653ba917d45c08f2916eab3077";

  it("generates 256-bit (64 hex char) cryptographic nonces that pass entropy checks", () => {
    const n1 = generatePresentationNonce();
    const n2 = generatePresentationNonce();
    expect(n1).toMatch(/^[0-9a-f]{64}$/);
    expect(n2).toMatch(/^[0-9a-f]{64}$/);
    expect(n1).not.toBe(n2);
    expect(hasMinimumNonceEntropy(n1)).toBe(true);
    expect(hasMinimumNonceEntropy(n2)).toBe(true);
  });

  it("rejects short, all-zero, repeated, or sequential nonces", () => {
    expect(hasMinimumNonceEntropy("")).toBe(false);
    expect(hasMinimumNonceEntropy("short-nonce-128bit")).toBe(false);
    expect(hasMinimumNonceEntropy("00".repeat(32))).toBe(false);
    expect(hasMinimumNonceEntropy("abcd".repeat(16))).toBe(false);

    const sequential = new Uint8Array(32);
    for (let i = 0; i < 32; i++) sequential[i] = i;
    expect(hasMinimumNonceEntropy(sequential)).toBe(false);
  });

  it("accepts a fresh high-entropy nonce once and rejects replays", () => {
    const now = Math.floor(Date.now() / 1000);
    const first = verifyAndConsumePresentationNonce(STRONG_HEX, now + 300, now);
    expect(first).toEqual({ ok: true });

    const replay = verifyAndConsumePresentationNonce(STRONG_HEX, now + 300, now + 10);
    expect(replay).toEqual({ ok: false, reason: "replay" });
  });

  it("rejects weak nonces before recording them", () => {
    const now = Math.floor(Date.now() / 1000);
    const res = verifyAndConsumePresentationNonce("00".repeat(32), now + 300, now);
    expect(res).toEqual({ ok: false, reason: "weak_entropy" });
    expect(isVerifyNonceConsumed("00".repeat(32), now)).toBe(false);
  });
});

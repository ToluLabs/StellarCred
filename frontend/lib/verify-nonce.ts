/**
 * lib/verify-nonce.ts
 *
 * Single-use enforcement for verify links carrying a `jti` (JWT-style token id).
 *
 * Stateless across tabs: the token id + its expiry are stored in sessionStorage
 * the first time the link is opened. Any subsequent open of the same `jti` in
 * the same browser session is rejected — mirroring the MemoryChallengeStore
 * pattern in @stellarcred/sdk (challenge.ts), but keyed per-browser-session
 * rather than in server memory.
 */

const KEY = "sc_verify_consumed";

/** Minimum presentation nonce byte length (32 bytes = 256 bits, #1087). */
export const MIN_NONCE_ENTROPY_BYTES = 32;
/** Minimum distinct byte values required across the leading 32 bytes (#1087). */
export const MIN_NONCE_DISTINCT_BYTES = 16;
/** Acceptable 1-bit popcount window across the leading 256 bits (#1087). */
export const MIN_NONCE_POPCOUNT = 64;
export const MAX_NONCE_POPCOUNT = 192;

const HEX_RE = /^(?:0x)?([0-9a-fA-F]+)$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

function popcountByte(b: number): number {
  let v = b & 0xff;
  let count = 0;
  while (v !== 0) {
    v &= v - 1;
    count++;
  }
  return count;
}

/**
 * Decode a presentation nonce string into raw bytes.
 * Supports hex (64+ chars), base64url (43+ chars), or raw UTF-8 strings.
 */
export function decodeNonceBytes(nonce: string): Uint8Array {
  const trimmed = nonce.trim();
  if (!trimmed) return new Uint8Array(0);

  const hexMatch = HEX_RE.exec(trimmed);
  if (
    hexMatch &&
    hexMatch[1].length % 2 === 0 &&
    hexMatch[1].length >= MIN_NONCE_ENTROPY_BYTES * 2
  ) {
    const hex = hexMatch[1];
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  if (BASE64URL_RE.test(trimmed) && trimmed.length >= 43) {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + "=".repeat(padLen);
    if (typeof Buffer !== "undefined") {
      return new Uint8Array(Buffer.from(padded, "base64"));
    }
    if (typeof atob === "function") {
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    }
  }

  return new TextEncoder().encode(trimmed);
}

/**
 * Verify that a presentation nonce carries at least 256 bits of cryptographic
 * entropy and is not weak, repeated, bit-biased, or sequential (#1087).
 */
export function hasMinimumNonceEntropy(nonce: string | Uint8Array): boolean {
  const bytes = typeof nonce === "string" ? decodeNonceBytes(nonce) : nonce;
  if (bytes.length < MIN_NONCE_ENTROPY_BYTES) {
    return false;
  }

  const sample = bytes.subarray(0, MIN_NONCE_ENTROPY_BYTES);
  const seen = new Set<number>();
  let popcount = 0;

  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    seen.add(b);
    popcount += popcountByte(b);
  }

  if (seen.size < MIN_NONCE_DISTINCT_BYTES) {
    return false;
  }
  if (popcount < MIN_NONCE_POPCOUNT || popcount > MAX_NONCE_POPCOUNT) {
    return false;
  }

  // Reject constant-stride sequences (e.g., 0,1,2..31 or 31,30..0).
  const firstDelta = (sample[1] - sample[0] + 256) % 256;
  let constantStride = true;
  for (let i = 2; i < sample.length; i++) {
    if ((sample[i] - sample[i - 1] + 256) % 256 !== firstDelta) {
      constantStride = false;
      break;
    }
  }
  return !constantStride;
}

/**
 * Generate a cryptographically random 256-bit (32-byte / 64-hex-char)
 * presentation nonce (#1087).
 */
export function generatePresentationNonce(): string {
  const bytes = new Uint8Array(MIN_NONCE_ENTROPY_BYTES);
  if (typeof crypto === "undefined" || typeof crypto.getRandomValues !== "function") {
    throw new Error("Cryptographically secure randomness (crypto.getRandomValues) is unavailable");
  }
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export type PresentationNonceResult =
  { ok: true } | { ok: false; reason: "weak_entropy" | "replay" };

/**
 * Enforce both minimum 256-bit cryptographic entropy and single-use replay
 * rejection for presentation exchange nonces (#1087).
 */
export function verifyAndConsumePresentationNonce(
  nonce: string,
  expiresAt: number,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): PresentationNonceResult {
  if (!nonce || !hasMinimumNonceEntropy(nonce)) {
    return { ok: false, reason: "weak_entropy" };
  }
  const accepted = consumeVerifyNonce(nonce, expiresAt, nowSeconds);
  if (!accepted) {
    return { ok: false, reason: "replay" };
  }
  return { ok: true };
}

interface ConsumedEntry {
  consumedAt: number;
  expiresAt: number;
}

type ConsumedMap = Record<string, ConsumedEntry>;

function readMap(): ConsumedMap {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as ConsumedMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeMap(map: ConsumedMap): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(map));
  } catch {
    /* storage full / disabled — fail open, verification still proceeds */
  }
}

export function pruneConsumed(map: ConsumedMap, nowSeconds: number): ConsumedMap {
  const next: ConsumedMap = {};
  for (const [jti, entry] of Object.entries(map)) {
    if (entry.expiresAt === 0 || entry.expiresAt > nowSeconds) {
      next[jti] = entry;
    }
  }
  return next;
}

export function isVerifyNonceConsumed(
  jti: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!jti) return false;
  const map = pruneConsumed(readMap(), nowSeconds);
  writeMap(map);
  return Object.prototype.hasOwnProperty.call(map, jti);
}

export function consumeVerifyNonce(
  jti: string,
  expiresAt: number,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  if (!jti) return true;
  const map = pruneConsumed(readMap(), nowSeconds);
  if (Object.prototype.hasOwnProperty.call(map, jti)) {
    writeMap(map);
    return false;
  }
  map[jti] = { consumedAt: nowSeconds, expiresAt: expiresAt || 0 };
  writeMap(map);
  return true;
}

export function __clearVerifyNoncesForTesting(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

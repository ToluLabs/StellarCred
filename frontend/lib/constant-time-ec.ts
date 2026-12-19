"use client";

/**
 * constant-time-ec.ts — Side-channel resistant client-side elliptic curve
 * and cryptographic memory hygiene utilities (#1091).
 *
 * Design principles:
 * 1. Never roll custom variable-time double-and-add scalar multiplication in JS.
 *    All scalar multiplications delegate to `@noble/curves`'s audited
 *    constant-time windowed multiplication (fixed-window / wNAF with
 *    constant-time table selection) over secp256k1 and NIST P-256.
 * 2. Browser-compatible constant-time byte comparison (`constantTimeEqual`)
 *    and branchless conditional selection (`constantTimeSelect`,
 *    `constantTimeSelectBytes`) without requiring `node:crypto`.
 * 3. Strict scalar range validation (`1 <= k < n`) and public-key point
 *    validation (rejecting point at infinity, off-curve points, and
 *    non-canonical encodings) before any ECDH or scalar operation.
 * 4. Explicit best-effort zeroization (`zeroizeBytes`) of ephemeral secret
 *    buffers in `finally` blocks.
 * 5. Built-in Welch's t-test statistical timing harness (`measureTimingVariance`)
 *    for automated regression testing against timing side channels.
 */

import { secp256k1 } from "@noble/curves/secp256k1.js";
import { p256 } from "@noble/curves/nist.js";

export type SupportedEcCurve = "secp256k1" | "p256";

/** Group orders (n) for supported elliptic curves. */
export const CURVE_ORDERS: Readonly<Record<SupportedEcCurve, bigint>> = {
  secp256k1: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  p256: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
};

export const SCALAR_BYTE_LENGTH = 32;

export class ConstantTimeEcError extends Error {
  readonly code:
    | "INVALID_SCALAR_LENGTH"
    | "SCALAR_OUT_OF_RANGE"
    | "INVALID_PUBLIC_KEY"
    | "LENGTH_MISMATCH";

  constructor(
    code:
      | "INVALID_SCALAR_LENGTH"
      | "SCALAR_OUT_OF_RANGE"
      | "INVALID_PUBLIC_KEY"
      | "LENGTH_MISMATCH",
    message: string,
  ) {
    super(message);
    this.name = "ConstantTimeEcError";
    this.code = code;
  }
}

/**
 * Constant-time byte-array equality check compatible with both browsers and
 * Node.js (including Web Workers).
 *
 * For equal-length inputs, executes an identical loop over every byte with no
 * early exit, preventing timing-oracle leaks on MACs, digests, or keys.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    // Perform a dummy pass over `a` so mismatched lengths still do work,
    // while keeping length itself non-secret (consistent with Node's timingSafeEqual).
    let dummy = 0;
    for (let i = 0; i < a.length; i++) {
      dummy |= a[i] ^ a[i];
    }
    return dummy !== 0 && false;
  }

  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Branchless constant-time byte selection.
 * Returns `a` when `condition` is `true`, and `b` when `condition` is `false`.
 */
export function constantTimeSelect(condition: boolean, a: number, b: number): number {
  const mask = -(condition ? 1 : 0) & 0xff;
  return ((a & mask) | (b & ~mask)) & 0xff;
}

/**
 * Branchless constant-time byte-array selection for equal-length buffers.
 * Iterates over every index without secret-dependent branches.
 */
export function constantTimeSelectBytes(
  condition: boolean,
  a: Uint8Array,
  b: Uint8Array,
): Uint8Array {
  if (a.length !== b.length) {
    throw new ConstantTimeEcError(
      "LENGTH_MISMATCH",
      `constantTimeSelectBytes requires equal-length inputs (got ${a.length} and ${b.length}).`,
    );
  }
  const mask = -(condition ? 1 : 0) & 0xff;
  const invMask = ~mask & 0xff;
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = (a[i] & mask) | (b[i] & invMask);
  }
  return out;
}

/**
 * Best-effort zeroization of sensitive byte buffers (private keys, scalars,
 * shared secrets). Safe to call with `undefined` entries in `finally` blocks.
 */
export function zeroizeBytes(...buffers: Array<Uint8Array | undefined | null>): void {
  for (const buf of buffers) {
    if (buf && buf.length > 0) {
      buf.fill(0);
    }
  }
}

/**
 * Parses a 32-byte big-endian scalar and validates that it lies strictly within
 * `[1, n - 1]` for the specified curve.
 */
export function validateScalarBounds(scalar: Uint8Array, curve: SupportedEcCurve): bigint {
  if (scalar.length !== SCALAR_BYTE_LENGTH) {
    throw new ConstantTimeEcError(
      "INVALID_SCALAR_LENGTH",
      `Scalar must be exactly ${SCALAR_BYTE_LENGTH} bytes for ${curve} (got ${scalar.length}).`,
    );
  }

  let value = 0n;
  for (let i = 0; i < SCALAR_BYTE_LENGTH; i++) {
    value = (value << 8n) | BigInt(scalar[i]);
  }

  const order = CURVE_ORDERS[curve];
  if (value < 1n || value >= order) {
    throw new ConstantTimeEcError(
      "SCALAR_OUT_OF_RANGE",
      `Scalar out of valid range [1, n - 1] for ${curve}.`,
    );
  }

  return value;
}

/**
 * Constant-time base-point scalar multiplication (`k * G`) on `secp256k1` or
 * `p256`. Delegates to `@noble/curves`'s audited constant-time windowed
 * multiplication and validates scalar bounds before execution.
 */
export function constantTimeScalarMulBase(
  curve: SupportedEcCurve,
  scalar: Uint8Array,
  compressed = false,
): Uint8Array {
  validateScalarBounds(scalar, curve);
  const scalarCopy = scalar.slice();
  try {
    return curve === "secp256k1"
      ? secp256k1.getPublicKey(scalarCopy, compressed)
      : p256.getPublicKey(scalarCopy, compressed);
  } finally {
    zeroizeBytes(scalarCopy);
  }
}

/**
 * Constant-time ECDH shared secret computation (`x(k * PeerPub)`).
 *
 * Validates:
 * - `privateKey` is a canonical 32-byte scalar in `[1, n - 1]`
 * - `peerPublicKey` is a valid, on-curve, non-infinity point on `curve`
 *
 * Returns the 32-byte x-coordinate of the shared point (unbiased raw ECDH
 * secret; callers MUST pass it through a KDF such as HKDF-SHA-256 before
 * using it as a symmetric key).
 */
export function constantTimeEcdhSharedSecret(
  curve: SupportedEcCurve,
  privateKey: Uint8Array,
  peerPublicKey: Uint8Array,
): Uint8Array {
  validateScalarBounds(privateKey, curve);

  const privCopy = privateKey.slice();
  let fullShared: Uint8Array | undefined;
  try {
    try {
      fullShared =
        curve === "secp256k1"
          ? secp256k1.getSharedSecret(privCopy, peerPublicKey, true)
          : p256.getSharedSecret(privCopy, peerPublicKey, true);
    } catch (err) {
      throw new ConstantTimeEcError(
        "INVALID_PUBLIC_KEY",
        `Invalid ${curve} peer public key: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Strip the 1-byte compressed prefix (0x02 / 0x03) to return the 32-byte x-coordinate.
    return fullShared.slice(1, 33);
  } finally {
    zeroizeBytes(privCopy, fullShared);
  }
}

export interface TimingLeakOptions {
  /** Number of timed samples per class (default: 400). */
  samples?: number;
  /** Number of untimed warmup iterations per class to stabilize JIT (default: 80). */
  warmup?: number;
  /** Welch's |t| threshold above which a timing leak is flagged (default: 4.5, dudect standard). */
  tThreshold?: number;
}

export interface TimingLeakReport {
  samplesPerClass: number;
  meanMsA: number;
  meanMsB: number;
  stdDevMsA: number;
  stdDevMsB: number;
  tStatistic: number;
  tThreshold: number;
  /** True when |tStatistic| <= tThreshold (no statistically significant timing leak detected). */
  passed: boolean;
}

function summarize(values: number[]): { mean: number; variance: number } {
  const n = values.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i];
  const mean = sum / n;

  let sqDiff = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    sqDiff += d * d;
  }
  return { mean, variance: n > 1 ? sqDiff / (n - 1) : 0 };
}

/**
 * Dudect-style Welch's t-test harness comparing execution timing of two
 * input classes (`fnA` vs `fnB`, e.g., low-Hamming-weight vs high-Hamming-weight
 * secret scalars).
 *
 * Interleaves A/B measurements to cancel out OS scheduler drift and CPU
 * frequency scaling, and trims extreme top-5% GC outliers from each class
 * before computing Welch's t-statistic.
 */
export function measureTimingVariance(
  fnA: () => void,
  fnB: () => void,
  options: TimingLeakOptions = {},
): TimingLeakReport {
  const samples = options.samples ?? 400;
  const warmup = options.warmup ?? 80;
  const tThreshold = options.tThreshold ?? 4.5;

  // Warmup JIT and caches
  for (let i = 0; i < warmup; i++) {
    fnA();
    fnB();
  }

  const timingsA: number[] = [];
  const timingsB: number[] = [];

  for (let i = 0; i < samples; i++) {
    // Alternate order on every iteration to eliminate systematic ordering bias.
    if ((i & 1) === 0) {
      const t0 = performance.now();
      fnA();
      const t1 = performance.now();
      fnB();
      const t2 = performance.now();
      timingsA.push(t1 - t0);
      timingsB.push(t2 - t1);
    } else {
      const t0 = performance.now();
      fnB();
      const t1 = performance.now();
      fnA();
      const t2 = performance.now();
      timingsB.push(t1 - t0);
      timingsA.push(t2 - t1);
    }
  }

  // Trim top 5% outliers (GC pauses / OS preemptions) from both distributions.
  const keepCount = Math.max(10, Math.floor(samples * 0.95));
  const trimmedA = timingsA.slice().sort((x, y) => x - y).slice(0, keepCount);
  const trimmedB = timingsB.slice().sort((x, y) => x - y).slice(0, keepCount);

  const statsA = summarize(trimmedA);
  const statsB = summarize(trimmedB);

  const se = Math.sqrt(statsA.variance / trimmedA.length + statsB.variance / trimmedB.length);
  const tStatistic = se === 0 ? 0 : (statsA.mean - statsB.mean) / se;

  return {
    samplesPerClass: trimmedA.length,
    meanMsA: statsA.mean,
    meanMsB: statsB.mean,
    stdDevMsA: Math.sqrt(statsA.variance),
    stdDevMsB: Math.sqrt(statsB.variance),
    tStatistic,
    tThreshold,
    passed: Math.abs(tStatistic) <= tThreshold,
  };
}

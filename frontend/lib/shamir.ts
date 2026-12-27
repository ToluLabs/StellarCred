"use client";

// Shamir's Secret Sharing (SSS) over Galois Field GF(256).
// Uses the standard Rijndael irreducible polynomial: P(x) = x^8 + x^4 + x^3 + x + 1 (0x11b)
// with generator g = 0x03.
//
// This enables splitting a sensitive secret (such as a 256-bit AES encryption key)
// into N shares such that any K (threshold) shares can restore the secret, while any
// K-1 or fewer shares reveal zero information about the secret.

// Constant-time arithmetic over GF(256) with the Rijndael irreducible
// polynomial P(x) = x^8 + x^4 + x^3 + x + 1 (0x11b).
//
// Avoids secret-indexed EXP/LOG lookup tables and early-exit zero branches so
// secret share bytes cannot leak through CPU cache lines or branch prediction
// side channels (#1091).

/** Addition in GF(256) is bitwise XOR. */
export function gfAdd(a: number, b: number): number {
  return (a ^ b) & 0xff;
}

/** Subtraction in GF(256) is identical to addition (bitwise XOR). */
export function gfSub(a: number, b: number): number {
  return (a ^ b) & 0xff;
}

/**
 * Constant-time multiplication in GF(256) using branchless Russian peasant
 * multiplication modulo 0x11b. Always executes all 8 bit iterations with no
 * secret-dependent branches or table lookups.
 */
export function gfMul(a: number, b: number): number {
  let x = a & 0xff;
  let y = b & 0xff;
  let product = 0;

  for (let bit = 0; bit < 8; bit++) {
    // Mask is 0xff when LSB of y is 1, else 0x00 (no branch).
    const lsbMask = -(y & 1) & 0xff;
    product ^= x & lsbMask;

    // Mask is 0xff when MSB of x is 1 before shifting left (no branch).
    const msbMask = -((x >> 7) & 1) & 0xff;
    x = ((x << 1) ^ (0x1b & msbMask)) & 0xff;
    y >>= 1;
  }

  return product & 0xff;
}

/**
 * Constant-time multiplicative inverse in GF(256) via Fermat's Little Theorem:
 * for all nonzero a in GF(2^8), a^(-1) = a^(2^8 - 2) = a^254.
 *
 * Uses a fixed addition chain of 7 squarings and 4 multiplications (zero
 * table lookups and zero secret-dependent branches).
 */
export function gfInv(a: number): number {
  const x = a & 0xff;
  if (x === 0) throw new Error("Zero has no multiplicative inverse in GF(256)");
  const x2 = gfMul(x, x); // a^2
  const x3 = gfMul(x2, x); // a^3
  const x6 = gfMul(x3, x3); // a^6
  const x12 = gfMul(x6, x6); // a^12
  const x15 = gfMul(x12, x3); // a^15
  const x30 = gfMul(x15, x15); // a^30
  const x60 = gfMul(x30, x30); // a^60
  const x120 = gfMul(x60, x60); // a^120
  const x126 = gfMul(x120, x6); // a^126
  const x127 = gfMul(x126, x); // a^127
  return gfMul(x127, x127); // a^254 = a^(-1)
}

/** Constant-time division in GF(256): a * b^(-1). Throws on division by zero. */
export function gfDiv(a: number, b: number): number {
  if ((b & 0xff) === 0) throw new Error("Division by zero in GF(256)");
  return gfMul(a, gfInv(b));
}

/**
 * Evaluates a polynomial with given coefficients at point x in GF(256) using
 * Horner's method with constant-time GF(256) multiplication.
 */
export function evaluatePolynomial(coeffs: Uint8Array, x: number): number {
  let result = 0;
  for (let i = coeffs.length - 1; i >= 0; i--) {
    result = gfAdd(gfMul(result, x), coeffs[i]);
  }
  return result;
}

export interface RawShare {
  /** 1-based index (x coordinate) in range [1, 255]. */
  index: number;
  /** Share data (y coordinates), same length as original secret. */
  data: Uint8Array;
}

/**
 * Splits a byte secret into `totalShares` shares with a reconstruction `threshold`.
 *
 * @param secret The secret bytes to split (e.g. 32-byte AES key).
 * @param totalShares Number of shares to generate (2 <= totalShares <= 255).
 * @param threshold Minimum number of shares required to reconstruct (2 <= threshold <= totalShares).
 */
export function splitSecret(
  secret: Uint8Array,
  totalShares: number,
  threshold: number,
): RawShare[] {
  if (secret.length === 0) {
    throw new Error("Secret must not be empty");
  }
  if (threshold < 2) {
    throw new Error("Threshold must be at least 2");
  }
  if (totalShares < threshold) {
    throw new Error("Total shares must be greater than or equal to threshold");
  }
  if (totalShares > 255) {
    throw new Error("Total shares cannot exceed 255 in GF(256)");
  }

  const shares: RawShare[] = Array.from({ length: totalShares }, (_, i) => ({
    index: i + 1,
    data: new Uint8Array(secret.length),
  }));

  for (let byteIdx = 0; byteIdx < secret.length; byteIdx++) {
    const coeffs = new Uint8Array(threshold);
    coeffs[0] = secret[byteIdx];

    // Generate random coefficients for degree 1 to threshold-1 using WebCrypto
    const randomBytes = crypto.getRandomValues(new Uint8Array(threshold - 1));
    for (let c = 1; c < threshold; c++) {
      coeffs[c] = randomBytes[c - 1];
    }

    for (let s = 0; s < totalShares; s++) {
      const x = shares[s].index;
      shares[s].data[byteIdx] = evaluatePolynomial(coeffs, x);
    }
  }

  return shares;
}

/**
 * Combines any K or more shares to reconstruct the original secret using Lagrange interpolation at x = 0.
 *
 * @param shares Array of at least K raw shares.
 */
export function combineShares(shares: RawShare[]): Uint8Array {
  if (!shares || shares.length < 2) {
    throw new Error("At least 2 shares are required to reconstruct secret");
  }

  const k = shares.length;
  const secretLen = shares[0].data.length;

  if (secretLen === 0) {
    throw new Error("Share data must not be empty");
  }

  // Validate shares
  const indicesSeen = new Set<number>();
  for (const s of shares) {
    if (!s || typeof s.index !== "number" || s.index < 1 || s.index > 255) {
      throw new Error(`Invalid share index: ${s?.index}. Must be between 1 and 255.`);
    }
    if (indicesSeen.has(s.index)) {
      throw new Error(`Duplicate share index detected: ${s.index}`);
    }
    indicesSeen.add(s.index);

    if (!s.data || s.data.length !== secretLen) {
      throw new Error("All shares must have the same data length");
    }
  }

  // Precompute Lagrange basis coefficients for each share at x = 0:
  // l_j(0) = Prod_{m != j} (0 - x_m) / (x_j - x_m)
  // In GF(256): (0 - x_m) = x_m and (x_j - x_m) = (x_j ^ x_m)
  const lagrangeCoeffs = new Uint8Array(k);
  for (let j = 0; j < k; j++) {
    const xj = shares[j].index;
    let l_j = 1;
    for (let m = 0; m < k; m++) {
      if (m === j) continue;
      const xm = shares[m].index;
      const num = xm;
      const den = xj ^ xm;
      l_j = gfMul(l_j, gfDiv(num, den));
    }
    lagrangeCoeffs[j] = l_j;
  }

  const secret = new Uint8Array(secretLen);
  for (let byteIdx = 0; byteIdx < secretLen; byteIdx++) {
    let acc = 0;
    for (let j = 0; j < k; j++) {
      const yj = shares[j].data[byteIdx];
      acc ^= gfMul(yj, lagrangeCoeffs[j]);
    }
    secret[byteIdx] = acc;
  }

  return secret;
}

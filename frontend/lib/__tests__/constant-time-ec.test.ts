import { describe, it, expect } from "vitest";
import {
  CURVE_ORDERS,
  ConstantTimeEcError,
  constantTimeEcdhSharedSecret,
  constantTimeEqual,
  constantTimeScalarMulBase,
  constantTimeSelect,
  constantTimeSelectBytes,
  measureTimingVariance,
  validateScalarBounds,
  zeroizeBytes,
} from "../constant-time-ec";
import { gfDiv, gfInv, gfMul } from "../shamir";

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("constant-time-ec (#1091)", () => {
  describe("constantTimeEqual", () => {
    it("returns true for identical buffers and false for any single-bit difference", () => {
      const a = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const b = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const c = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 9]);
      const d = new Uint8Array([0, 2, 3, 4, 5, 6, 7, 8]);

      expect(constantTimeEqual(a, b)).toBe(true);
      expect(constantTimeEqual(a, c)).toBe(false);
      expect(constantTimeEqual(a, d)).toBe(false);
    });

    it("returns false for mismatched lengths without throwing", () => {
      expect(constantTimeEqual(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2]))).toBe(false);
      expect(constantTimeEqual(new Uint8Array([]), new Uint8Array([]))).toBe(true);
    });
  });

  describe("constantTimeSelect and constantTimeSelectBytes", () => {
    it("selects bytes branchlessly", () => {
      expect(constantTimeSelect(true, 0xab, 0xcd)).toBe(0xab);
      expect(constantTimeSelect(false, 0xab, 0xcd)).toBe(0xcd);

      const a = new Uint8Array([0x11, 0x22, 0x33]);
      const b = new Uint8Array([0xaa, 0xbb, 0xcc]);
      expect(Array.from(constantTimeSelectBytes(true, a, b))).toEqual([0x11, 0x22, 0x33]);
      expect(Array.from(constantTimeSelectBytes(false, a, b))).toEqual([0xaa, 0xbb, 0xcc]);
    });

    it("throws LENGTH_MISMATCH for unequal lengths", () => {
      expect(() =>
        constantTimeSelectBytes(true, new Uint8Array([1, 2]), new Uint8Array([1])),
      ).toThrowError(ConstantTimeEcError);
    });
  });

  describe("zeroizeBytes", () => {
    it("wipes buffers in place and ignores undefined/null", () => {
      const secret = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
      zeroizeBytes(secret, undefined, null);
      expect(Array.from(secret)).toEqual([0, 0, 0, 0]);
    });
  });

  describe("validateScalarBounds", () => {
    it("accepts valid scalars in [1, n - 1]", () => {
      const one = new Uint8Array(32);
      one[31] = 1;
      expect(validateScalarBounds(one, "secp256k1")).toBe(1n);
      expect(validateScalarBounds(one, "p256")).toBe(1n);
    });

    it("rejects zero scalar, order n, and wrong lengths", () => {
      const zero = new Uint8Array(32);
      expect(() => validateScalarBounds(zero, "secp256k1")).toThrowError(ConstantTimeEcError);
      expect(() => validateScalarBounds(zero, "p256")).toThrowError(ConstantTimeEcError);

      const secpOrderBytes = hexToBytes(CURVE_ORDERS.secp256k1.toString(16).padStart(64, "0"));
      expect(() => validateScalarBounds(secpOrderBytes, "secp256k1")).toThrowError(
        ConstantTimeEcError,
      );

      const p256OrderBytes = hexToBytes(CURVE_ORDERS.p256.toString(16).padStart(64, "0"));
      expect(() => validateScalarBounds(p256OrderBytes, "p256")).toThrowError(ConstantTimeEcError);

      expect(() => validateScalarBounds(new Uint8Array(31), "secp256k1")).toThrowError(
        ConstantTimeEcError,
      );
    });
  });

  describe("constantTimeScalarMulBase", () => {
    it("matches the secp256k1 generator point G for scalar = 1", () => {
      const one = new Uint8Array(32);
      one[31] = 1;
      const pub = constantTimeScalarMulBase("secp256k1", one, true);
      expect(bytesToHex(pub)).toBe(
        "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
      );
    });

    it("matches the NIST P-256 generator point G for scalar = 1", () => {
      const one = new Uint8Array(32);
      one[31] = 1;
      const pub = constantTimeScalarMulBase("p256", one, true);
      expect(bytesToHex(pub)).toBe(
        "036b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296",
      );
    });
  });

  describe("constantTimeEcdhSharedSecret", () => {
    it("derives identical 32-byte shared secrets for both peers on secp256k1 and p256", () => {
      const alicePriv = hexToBytes(
        "1111111111111111111111111111111111111111111111111111111111111111",
      );
      const bobPriv = hexToBytes(
        "2222222222222222222222222222222222222222222222222222222222222222",
      );

      for (const curve of ["secp256k1", "p256"] as const) {
        const alicePub = constantTimeScalarMulBase(curve, alicePriv, false);
        const bobPub = constantTimeScalarMulBase(curve, bobPriv, false);

        const s1 = constantTimeEcdhSharedSecret(curve, alicePriv, bobPub);
        const s2 = constantTimeEcdhSharedSecret(curve, bobPriv, alicePub);

        expect(s1.length).toBe(32);
        expect(constantTimeEqual(s1, s2)).toBe(true);
      }
    });

    it("rejects off-curve and malformed peer public keys", () => {
      const alicePriv = hexToBytes(
        "1111111111111111111111111111111111111111111111111111111111111111",
      );
      const badPoint = new Uint8Array(65);
      badPoint[0] = 0x04; // (0, 0) is not on secp256k1 or P-256

      expect(() => constantTimeEcdhSharedSecret("secp256k1", alicePriv, badPoint)).toThrowError(
        ConstantTimeEcError,
      );
      expect(() => constantTimeEcdhSharedSecret("p256", alicePriv, badPoint)).toThrowError(
        ConstantTimeEcError,
      );
    });
  });

  describe("constant-time GF(256) Shamir field arithmetic remediation", () => {
    it("satisfies multiplicative inverse identity a * gfInv(a) === 1 for all 255 nonzero elements", () => {
      for (let a = 1; a < 256; a++) {
        const inv = gfInv(a);
        expect(gfMul(a, inv)).toBe(1);
        expect(gfDiv(a, a)).toBe(1);
        expect(gfDiv(0, a)).toBe(0);
      }
      expect(gfMul(0, 0xab)).toBe(0);
      expect(gfMul(0xab, 0)).toBe(0);
    });
  });

  describe("measureTimingVariance (Welch's t-test harness)", () => {
    it("detects an intentionally variable-time function", () => {
      let sink = 0;
      const report = measureTimingVariance(
        () => {
          for (let i = 0; i < 50; i++) sink ^= i;
        },
        () => {
          for (let i = 0; i < 20_000; i++) sink ^= i;
        },
        { samples: 120, warmup: 20, tThreshold: 4.5 },
      );
      expect(sink).toBeGreaterThanOrEqual(0);
      expect(report.passed).toBe(false);
      expect(Math.abs(report.tStatistic)).toBeGreaterThan(4.5);
    });

    it("validates constant-time scalar multiplication across extreme Hamming-weight scalars", () => {
      // Low Hamming weight scalar (1 set bit) vs high Hamming weight scalar (nearly all 1s)
      const lowHw = hexToBytes("0000000000000000000000000000000000000000000000000000000000000002");
      const highHw = hexToBytes("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd036413f");

      const report = measureTimingVariance(
        () => {
          constantTimeScalarMulBase("secp256k1", lowHw, true);
        },
        () => {
          constantTimeScalarMulBase("secp256k1", highHw, true);
        },
        // Use a generous threshold in shared CI runners where OS jitter is higher,
        // while still catching any real variable-time double-and-add disparity.
        { samples: 120, warmup: 30, tThreshold: 10 },
      );

      expect(report.samplesPerClass).toBeGreaterThan(0);
      expect(report.passed).toBe(true);
    });
  });
});

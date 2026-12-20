# Client-Side Cryptographic Side-Channel Resistance Review (#1091)

This document records the side-channel security audit of StellarCred's client-side elliptic curve and finite-field cryptographic operations, the remediations applied, and the automated timing-leak regression harness.

## 1. Threat Model

In browser and Web Worker contexts, co-located scripts or shared-hardware tenants can attempt to recover secret scalars or credential wrap keys via:

- **Cache-timing attacks**: Secret-dependent array indexing (e.g., S-boxes, precomputed `LOG`/`EXP` lookup tables, or non-constant-time scalar multiplication point tables).
- **Branch-timing attacks**: Secret-dependent early exits (`if (bit === 1) add()`, `if (a === 0) return 0`, or short-circuiting `===` comparisons on MACs/digests).
- **Invalid-curve / small-subgroup attacks**: Unvalidated peer public keys passed into ECDH scalar multiplication.
- **Residual secret exposure**: Retaining raw private scalars or shared secrets in `Uint8Array` buffers longer than necessary.

## 2. Inventory & Audit Findings

| Component | Curve / Field | Library / Implementation | Audit Status | Notes |
|-----------|---------------|--------------------------|--------------|-------|
| `frontend/lib/shamir.ts` | `GF(2^8)` (`0x11b`) | Previously `EXP`/`LOG` lookup tables with `if (a === 0 \|\| b === 0) return 0` | **Remediated** | Replaced with branchless constant-time Russian peasant multiplication (`gfMul`) and fixed addition-chain Fermat inversion (`a^254`, `gfInv`). Zero lookup tables, zero secret-dependent branches. |
| `frontend/lib/constant-time-ec.ts` | `secp256k1`, `NIST P-256` | `@noble/curves` (`^2.2.0`) | **Added & Verified** | Provides `constantTimeScalarMulBase`, `constantTimeEcdhSharedSecret`, `constantTimeEqual`, `constantTimeSelect`, `constantTimeSelectBytes`, `validateScalarBounds`, and `zeroizeBytes`. |
| `frontend/packages/issuer/src/index.ts` | `secp256k1` | `@noble/curves/secp256k1.js` (RFC 6979) | **Verified** | Server-only (`typeof window !== "undefined"` guard). Uses `@noble/curves` constant-time wNAF windowed multiplication and deterministic RFC 6979 nonces. |
| `frontend/packages/sdk/src/key-derivation.ts` | `Ed25519` | `@noble/curves/ed25519.js` | **Verified** | Uses `@noble/curves` constant-time Edwards curve scalar multiplication and wipes intermediate seed/private-key buffers in `finally` blocks. |
| `frontend/lib/qr-ephemeral-transfer.ts` | `NIST P-256` ECDH + `AES-256-GCM` | Browser / Node `crypto.subtle` (WebCrypto) | **Verified** | Delegates ECDH, HKDF-SHA-256, and AES-GCM to native constant-time platform cryptography (BoringSSL / OpenSSL / NSS) with non-extractable ephemeral private keys. |
| `frontend/lib/proof.ts` / `bb.js` | `BN254` (UltraHonk WASM) | `@aztec/bb.js@0.87.0` | **Reviewed** | Proof generation executes in isolated Web Worker WASM memory (`crossOriginIsolated` when supported). Artifact integrity is verified via signed manifests before instantiation (see `SIGNED_CIRCUIT_MANIFEST.md`). |
| `frontend/lib/crypto.ts` | Byte comparison | `node:crypto` `timingSafeEqual` | **Verified** | Server-only; browser/worker code uses `constantTimeEqual` from `frontend/lib/constant-time-ec.ts`. |

## 3. Constant-Time Guarantees in `frontend/lib/constant-time-ec.ts`

1. **No custom variable-time scalar multiplication**: All scalar multiplications delegate to `@noble/curves`'s audited constant-time windowed implementation.
2. **Strict scalar bounds checking**: `validateScalarBounds` rejects zero scalars, scalars `>= n`, and non-32-byte inputs before any group operation.
3. **On-curve point validation**: `constantTimeEcdhSharedSecret` rejects point-at-infinity, off-curve points, and malformed encodings before returning the 32-byte shared x-coordinate.
4. **Memory hygiene**: Ephemeral scalar copies and intermediate buffers are wiped via `zeroizeBytes(...)` inside `finally` blocks.

## 4. Automated Timing-Leak Validation (Welch's t-test)

`measureTimingVariance(fnA, fnB, options)` implements a dudect-style interleaved Welch's t-test:

- Runs JIT warmup iterations before collecting samples.
- Alternates execution order (`A, B` vs `B, A`) on every sample to cancel scheduler drift and CPU frequency scaling.
- Trims top-5% GC/preemption outliers from each class.
- Computes Welch's $t$-statistic and asserts $|t| \le \text{threshold}$.

Run the regression suite locally:

```bash
cd frontend
pnpm exec vitest run lib/__tests__/constant-time-ec.test.ts lib/__tests__/shamir.test.ts
```

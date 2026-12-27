# Signed Manifest Verification for Downloadable Circuit Artifacts (#1094)

To protect users against CDN compromise or supply-chain tampering of zero-knowledge circuit artifacts and proving keys, StellarCred supports Ed25519-signed artifact manifests verified client-side before any downloaded artifact is parsed or executed in `UltraHonkBackend`.

## 1. Threat Model

If an attacker tampers with `/circuits/<type>.json` or proving/verification key files hosted on a CDN or static bucket, a client could silently generate invalid proofs or execute weakened circuit constraints. Signed manifest verification ensures:

1. **Authenticity**: The manifest is signed offline with a release Ed25519 private key whose public key is pinned in the client build (`trustedPublicKeys[keyId]`).
2. **Integrity**: Every downloaded artifact's exact byte size and SHA-256 digest are verified in constant time (`constantTimeEqual`) before `JSON.parse()` or WASM instantiation.
3. **Key Rotation**: Manifests carry a `keyId` so multiple public keys can be trusted simultaneously during key rotation windows.

## 2. Manifest Format

```json
{
  "payload": {
    "schemaVersion": "1.0.0",
    "release": "v1.0.0",
    "generatedAt": "2026-12-01T00:00:00.000Z",
    "algorithm": "Ed25519",
    "keyId": "stellarcred-circuits-v1",
    "artifacts": {
      "kyc": {
        "path": "/circuits/kyc.json",
        "sha256": "<64-hex-sha256>",
        "size": 123456,
        "circuitVersion": "1.0.0",
        "vkVersion": 1
      }
    }
  },
  "signature": "<128-hex-ed25519-signature-over-canonical-json>"
}
```

The signature is computed over the UTF-8 bytes of `canonicalizeJson(payload)` (recursively sorted object keys, no extraneous whitespace).

## 3. CLI Usage (`scripts/sign-circuit-manifest.mjs`)

Generate a new Ed25519 release signing keypair:

```bash
node scripts/sign-circuit-manifest.mjs keygen
```

Sign all compiled circuit artifacts in `frontend/public/circuits`:

```bash
CIRCUIT_MANIFEST_SIGNING_KEY=<64-hex-seed> \
  node scripts/sign-circuit-manifest.mjs sign \
  --circuits-dir frontend/public/circuits \
  --out frontend/public/circuits/manifest.signed.json \
  --key-id stellarcred-circuits-v1 \
  --release v1.0.0
```

Verify a signed manifest against on-disk artifacts:

```bash
node scripts/sign-circuit-manifest.mjs verify \
  --manifest frontend/public/circuits/manifest.signed.json \
  --circuits-dir frontend/public/circuits \
  --public-key-hex <64-hex-pubkey>
```

## 4. Client Integration

`frontend/lib/circuit-artifact-integrity.ts` runs in both browsers and Web Workers (`proof-worker.ts`). Enable enforcement in `frontend/lib/proof.ts`:

```ts
import { configureCircuitIntegrity } from "@/lib/proof";

configureCircuitIntegrity({
  manifestUrl: "/circuits/manifest.signed.json",
  trustedPublicKeys: {
    "stellarcred-circuits-v1": "<pinned-64-hex-ed25519-public-key>",
  },
});
```

Any signature mismatch, untrusted `keyId`, missing manifest entry, byte-size mismatch, or SHA-256 mismatch throws a `CircuitArtifactIntegrityError` and aborts prover initialization.

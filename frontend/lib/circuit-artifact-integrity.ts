"use client";

/**
 * circuit-artifact-integrity.ts — Client-side signed manifest verification for
 * downloadable circuit artifacts and proving keys (#1094).
 *
 * Mitigates CDN / supply-chain tampering by verifying:
 * 1. The manifest schema and signing key ID against a pinned allowlist of
 *    Ed25519 public keys.
 * 2. The Ed25519 cryptographic signature over the canonical JSON representation
 *    of the manifest payload.
 * 3. The exact byte length and SHA-256 hash (compared in constant time via
 *    `constantTimeEqual`) of every downloaded circuit artifact BEFORE parsing
 *    JSON or passing bytecode into the UltraHonk WASM prover.
 *
 * Context-free (uses `@noble/curves/ed25519.js` and `@noble/hashes/sha2.js`, no
 * `node:crypto` or DOM), so it executes identically in browsers, Web Workers
 * (`proof-worker.ts`), and Node.js test environments.
 */

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { constantTimeEqual } from "./constant-time-ec";

export interface CircuitArtifactManifestEntry {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly circuitVersion?: string;
  readonly vkVersion?: number;
}

export interface CircuitArtifactManifestPayload {
  readonly schemaVersion: "1.0.0";
  readonly release: string;
  readonly generatedAt: string;
  readonly algorithm: "Ed25519";
  readonly keyId: string;
  readonly artifacts: Readonly<Record<string, CircuitArtifactManifestEntry>>;
}

export interface SignedCircuitArtifactManifest {
  readonly payload: CircuitArtifactManifestPayload;
  /** 128-character hex-encoded 64-byte Ed25519 signature over canonical JSON bytes of `payload`. */
  readonly signature: string;
}

export type CircuitIntegrityErrorCode =
  | "INVALID_MANIFEST_SCHEMA"
  | "UNTRUSTED_KEY_ID"
  | "INVALID_SIGNATURE"
  | "ARTIFACT_NOT_IN_MANIFEST"
  | "SIZE_MISMATCH"
  | "HASH_MISMATCH"
  | "MANIFEST_FETCH_FAILED";

export class CircuitArtifactIntegrityError extends Error {
  readonly code: CircuitIntegrityErrorCode;

  constructor(code: CircuitIntegrityErrorCode, message: string) {
    super(message);
    this.name = "CircuitArtifactIntegrityError";
    this.code = code;
  }
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new CircuitArtifactIntegrityError(
      "INVALID_MANIFEST_SCHEMA",
      "Invalid hexadecimal encoding in manifest.",
    );
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Deterministic canonical JSON serializer (recursively sorted object keys).
 * Must match `scripts/sign-circuit-manifest.mjs#canonicalizeJson`.
 */
export function canonicalizeManifestPayload(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalizeManifestPayload(item)).join(",") + "]";
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    if (record[key] === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalizeManifestPayload(record[key])}`);
  }
  return "{" + entries.join(",") + "}";
}

function assertValidManifestSchema(
  manifest: unknown,
): asserts manifest is SignedCircuitArtifactManifest {
  if (!manifest || typeof manifest !== "object") {
    throw new CircuitArtifactIntegrityError(
      "INVALID_MANIFEST_SCHEMA",
      "Signed circuit manifest must be a JSON object.",
    );
  }

  const m = manifest as Record<string, unknown>;
  const p = m.payload as Record<string, unknown> | undefined;

  if (
    !p ||
    typeof p !== "object" ||
    p.schemaVersion !== "1.0.0" ||
    p.algorithm !== "Ed25519" ||
    typeof p.keyId !== "string" ||
    p.keyId.length === 0 ||
    typeof p.release !== "string" ||
    typeof p.generatedAt !== "string" ||
    !p.artifacts ||
    typeof p.artifacts !== "object"
  ) {
    throw new CircuitArtifactIntegrityError(
      "INVALID_MANIFEST_SCHEMA",
      "Signed circuit manifest payload is missing required fields or has an unsupported version.",
    );
  }

  if (typeof m.signature !== "string" || !/^[0-9a-fA-F]{128}$/.test(m.signature)) {
    throw new CircuitArtifactIntegrityError(
      "INVALID_SIGNATURE",
      "Signed circuit manifest signature must be a 128-character hex Ed25519 signature.",
    );
  }
}

/**
 * Verifies a `SignedCircuitArtifactManifest` against a map of trusted
 * `{ [keyId]: publicKeyHex }` Ed25519 public keys.
 *
 * Throws `CircuitArtifactIntegrityError` if the schema is malformed, the keyId
 * is not pinned/trusted, or the Ed25519 signature does not verify.
 */
export function verifySignedCircuitManifest(
  manifest: unknown,
  trustedPublicKeys: Readonly<Record<string, string>>,
): CircuitArtifactManifestPayload {
  assertValidManifestSchema(manifest);

  const { payload, signature } = manifest;
  const pubKeyHex = Object.prototype.hasOwnProperty.call(trustedPublicKeys, payload.keyId)
    ? trustedPublicKeys[payload.keyId]
    : undefined;

  if (!pubKeyHex) {
    throw new CircuitArtifactIntegrityError(
      "UNTRUSTED_KEY_ID",
      `Circuit manifest signing key "${payload.keyId}" is not in the trusted key allowlist.`,
    );
  }

  const canonicalBytes = new TextEncoder().encode(canonicalizeManifestPayload(payload));
  const sigBytes = hexToBytes(signature);
  const pubBytes = hexToBytes(pubKeyHex);

  let valid = false;
  try {
    valid = ed25519.verify(sigBytes, canonicalBytes, pubBytes);
  } catch {
    valid = false;
  }

  if (!valid) {
    throw new CircuitArtifactIntegrityError(
      "INVALID_SIGNATURE",
      `Ed25519 signature verification failed for circuit manifest (keyId="${payload.keyId}").`,
    );
  }

  return payload;
}

/**
 * Verifies downloaded circuit artifact bytes against an already-verified
 * `CircuitArtifactManifestPayload`. Checks both exact byte size and constant-time
 * SHA-256 digest before returning.
 */
export function verifyCircuitArtifactBytes(
  artifactName: string,
  bytes: Uint8Array,
  verifiedPayload: CircuitArtifactManifestPayload,
): CircuitArtifactManifestEntry {
  const entry = Object.prototype.hasOwnProperty.call(verifiedPayload.artifacts, artifactName)
    ? verifiedPayload.artifacts[artifactName]
    : undefined;

  if (!entry) {
    throw new CircuitArtifactIntegrityError(
      "ARTIFACT_NOT_IN_MANIFEST",
      `Circuit artifact "${artifactName}" is not listed in the signed manifest.`,
    );
  }

  if (bytes.byteLength !== entry.size) {
    throw new CircuitArtifactIntegrityError(
      "SIZE_MISMATCH",
      `Circuit artifact "${artifactName}" byte length mismatch: expected ${entry.size}, got ${bytes.byteLength}.`,
    );
  }

  const expectedDigest = hexToBytes(entry.sha256);
  const actualDigest = sha256(bytes);

  if (!constantTimeEqual(actualDigest, expectedDigest)) {
    throw new CircuitArtifactIntegrityError(
      "HASH_MISMATCH",
      `SHA-256 integrity check failed for circuit artifact "${artifactName}". Refusing to execute potentially tampered artifact.`,
    );
  }

  return entry;
}

export interface CircuitIntegrityOptions {
  /** URL to fetch the signed manifest from (default: "/circuits/manifest.signed.json"). */
  manifestUrl?: string;
  /** Pinned map of trusted Ed25519 public keys keyed by `keyId`. */
  trustedPublicKeys: Readonly<Record<string, string>>;
  /** Optional custom `fetch` implementation for testing or non-browser environments. */
  fetchFn?: typeof fetch;
}

/**
 * Fetches the signed circuit manifest, verifies its Ed25519 signature, fetches
 * the requested circuit artifact bytes, verifies SHA-256 + byte size, and
 * returns the verified raw bytes and parsed JSON object.
 */
export async function fetchAndVerifyCircuitArtifact<T = unknown>(
  artifactName: string,
  options: CircuitIntegrityOptions,
): Promise<{ bytes: Uint8Array; artifact: T; entry: CircuitArtifactManifestEntry }> {
  const fetchImpl = options.fetchFn ?? fetch;
  const manifestUrl = options.manifestUrl ?? "/circuits/manifest.signed.json";

  const manifestRes = await fetchImpl(manifestUrl);
  if (!manifestRes.ok) {
    throw new CircuitArtifactIntegrityError(
      "MANIFEST_FETCH_FAILED",
      `Failed to fetch signed circuit manifest from ${manifestUrl} (HTTP ${manifestRes.status}).`,
    );
  }

  const signedManifest = (await manifestRes.json()) as unknown;
  const verifiedPayload = verifySignedCircuitManifest(signedManifest, options.trustedPublicKeys);

  const entry = Object.prototype.hasOwnProperty.call(verifiedPayload.artifacts, artifactName)
    ? verifiedPayload.artifacts[artifactName]
    : undefined;
  if (!entry) {
    throw new CircuitArtifactIntegrityError(
      "ARTIFACT_NOT_IN_MANIFEST",
      `Circuit artifact "${artifactName}" is not listed in the signed manifest.`,
    );
  }

  const artifactRes = await fetchImpl(entry.path);
  if (!artifactRes.ok) {
    throw new CircuitArtifactIntegrityError(
      "MANIFEST_FETCH_FAILED",
      `Failed to fetch circuit artifact "${artifactName}" from ${entry.path} (HTTP ${artifactRes.status}).`,
    );
  }

  const bytes = new Uint8Array(await artifactRes.arrayBuffer());
  verifyCircuitArtifactBytes(artifactName, bytes, verifiedPayload);

  const artifact = JSON.parse(new TextDecoder().decode(bytes)) as T;
  return { bytes, artifact, entry };
}

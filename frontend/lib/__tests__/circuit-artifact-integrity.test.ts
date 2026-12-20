import { describe, it, expect, vi } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  canonicalizeManifestPayload,
  CircuitArtifactIntegrityError,
  fetchAndVerifyCircuitArtifact,
  verifyCircuitArtifactBytes,
  verifySignedCircuitManifest,
  type CircuitArtifactManifestPayload,
  type SignedCircuitArtifactManifest,
} from "../circuit-artifact-integrity";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function makeSignedTestManifest(
  artifactJson: string,
  artifactName = "kyc",
  keyId = "release-key-1",
): {
  signedManifest: SignedCircuitArtifactManifest;
  publicKeyHex: string;
  artifactBytes: Uint8Array;
} {
  const privKey = new Uint8Array(32).fill(0x42);
  const pubKey = ed25519.getPublicKey(privKey);
  const artifactBytes = new TextEncoder().encode(artifactJson);
  const digestHex = bytesToHex(sha256(artifactBytes));

  const payload: CircuitArtifactManifestPayload = {
    schemaVersion: "1.0.0",
    release: "v1.0.0",
    generatedAt: "2026-12-01T00:00:00Z",
    algorithm: "Ed25519",
    keyId,
    artifacts: {
      [artifactName]: {
        path: `/circuits/${artifactName}.json`,
        sha256: digestHex,
        size: artifactBytes.byteLength,
        circuitVersion: "1.0.0",
        vkVersion: 1,
      },
    },
  };

  const canonical = new TextEncoder().encode(canonicalizeManifestPayload(payload));
  const sig = ed25519.sign(canonical, privKey);

  return {
    signedManifest: {
      payload,
      signature: bytesToHex(sig),
    },
    publicKeyHex: bytesToHex(pubKey),
    artifactBytes,
  };
}

describe("circuit-artifact-integrity (#1094)", () => {
  const sampleCircuit = JSON.stringify({
    bytecode: "H4sIAAAAAAAAA==",
    circuit_version: "1.0.0",
    circuit_vk_version: 1,
  });

  it("verifies a validly signed manifest and matching artifact bytes", () => {
    const { signedManifest, publicKeyHex, artifactBytes } = makeSignedTestManifest(sampleCircuit);

    const verified = verifySignedCircuitManifest(signedManifest, {
      "release-key-1": publicKeyHex,
    });
    expect(verified.release).toBe("v1.0.0");

    const entry = verifyCircuitArtifactBytes("kyc", artifactBytes, verified);
    expect(entry.path).toBe("/circuits/kyc.json");
    expect(entry.size).toBe(artifactBytes.byteLength);
  });

  it("rejects manifests signed by an untrusted keyId", () => {
    const { signedManifest, publicKeyHex } = makeSignedTestManifest(
      sampleCircuit,
      "kyc",
      "unknown-key",
    );

    expect(() =>
      verifySignedCircuitManifest(signedManifest, { "release-key-1": publicKeyHex }),
    ).toThrowError(
      expect.objectContaining({
        name: "CircuitArtifactIntegrityError",
        code: "UNTRUSTED_KEY_ID",
      }),
    );
  });

  it("rejects manifests with a tampered payload or forged signature", () => {
    const { signedManifest, publicKeyHex } = makeSignedTestManifest(sampleCircuit);

    const tampered: SignedCircuitArtifactManifest = {
      ...signedManifest,
      payload: {
        ...signedManifest.payload,
        release: "v9.9.9-tampered",
      },
    };

    expect(() =>
      verifySignedCircuitManifest(tampered, { "release-key-1": publicKeyHex }),
    ).toThrowError(
      expect.objectContaining({
        name: "CircuitArtifactIntegrityError",
        code: "INVALID_SIGNATURE",
      }),
    );

    const wrongPubKey = bytesToHex(ed25519.getPublicKey(new Uint8Array(32).fill(0x99)));
    expect(() =>
      verifySignedCircuitManifest(signedManifest, { "release-key-1": wrongPubKey }),
    ).toThrowError(
      expect.objectContaining({
        name: "CircuitArtifactIntegrityError",
        code: "INVALID_SIGNATURE",
      }),
    );
  });

  it("rejects tampered artifact bytes (same length) with HASH_MISMATCH", () => {
    const { signedManifest, publicKeyHex, artifactBytes } = makeSignedTestManifest(sampleCircuit);
    const verified = verifySignedCircuitManifest(signedManifest, {
      "release-key-1": publicKeyHex,
    });

    const tamperedBytes = artifactBytes.slice();
    tamperedBytes[0] ^= 0x01;

    expect(() => verifyCircuitArtifactBytes("kyc", tamperedBytes, verified)).toThrowError(
      expect.objectContaining({
        name: "CircuitArtifactIntegrityError",
        code: "HASH_MISMATCH",
      }),
    );
  });

  it("rejects truncated/extended artifact bytes with SIZE_MISMATCH", () => {
    const { signedManifest, publicKeyHex, artifactBytes } = makeSignedTestManifest(sampleCircuit);
    const verified = verifySignedCircuitManifest(signedManifest, {
      "release-key-1": publicKeyHex,
    });

    expect(() =>
      verifyCircuitArtifactBytes("kyc", artifactBytes.slice(0, artifactBytes.length - 1), verified),
    ).toThrowError(
      expect.objectContaining({
        name: "CircuitArtifactIntegrityError",
        code: "SIZE_MISMATCH",
      }),
    );
  });

  it("rejects artifacts not declared in the manifest", () => {
    const { signedManifest, publicKeyHex, artifactBytes } = makeSignedTestManifest(sampleCircuit);
    const verified = verifySignedCircuitManifest(signedManifest, {
      "release-key-1": publicKeyHex,
    });

    expect(() => verifyCircuitArtifactBytes("age", artifactBytes, verified)).toThrowError(
      expect.objectContaining({
        name: "CircuitArtifactIntegrityError",
        code: "ARTIFACT_NOT_IN_MANIFEST",
      }),
    );
  });

  it("fetches, verifies, and parses a valid circuit artifact end-to-end", async () => {
    const { signedManifest, publicKeyHex, artifactBytes } = makeSignedTestManifest(sampleCircuit);

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === "/circuits/manifest.signed.json") {
        return new Response(JSON.stringify(signedManifest), { status: 200 });
      }
      if (u === "/circuits/kyc.json") {
        return new Response(new Uint8Array(artifactBytes), { status: 200 });
        return new Response(artifactBytes.buffer.slice(0) as ArrayBuffer, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await fetchAndVerifyCircuitArtifact<{ bytecode: string }>("kyc", {
      trustedPublicKeys: { "release-key-1": publicKeyHex },
      fetchFn: mockFetch,
    });

    expect(result.artifact.bytecode).toBe("H4sIAAAAAAAAA==");
    expect(result.bytes.byteLength).toBe(artifactBytes.byteLength);
  });

  it("blocks execution when a CDN serves tampered circuit bytes", async () => {
    const { signedManifest, publicKeyHex } = makeSignedTestManifest(sampleCircuit);
    const maliciousCircuit = JSON.stringify({
      bytecode: "EVIL_BYTECODE",
      circuit_version: "1.0.0",
      circuit_vk_version: 1,
    });

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u === "/circuits/manifest.signed.json") {
        return new Response(JSON.stringify(signedManifest), { status: 200 });
      }
      return new Response(maliciousCircuit, { status: 200 });
    }) as unknown as typeof fetch;

    await expect(
      fetchAndVerifyCircuitArtifact("kyc", {
        trustedPublicKeys: { "release-key-1": publicKeyHex },
        fetchFn: mockFetch,
      }),
    ).rejects.toBeInstanceOf(CircuitArtifactIntegrityError);
  });
});

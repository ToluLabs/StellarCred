import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildCircuitArtifactManifestPayload,
  canonicalizeJson,
  deriveEd25519PublicKeyHex,
  generateEd25519KeypairHex,
  signCircuitArtifactManifest,
  verifyCircuitArtifactManifest,
} from "../scripts/sign-circuit-manifest.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const REAL_CIRCUITS_DIR = path.join(REPO_ROOT, "frontend", "public", "circuits");

describe("sign-circuit-manifest (#1094)", () => {
  it("canonicalizes JSON deterministically regardless of key insertion order", () => {
    const a = { z: 1, a: { d: 2, c: 3 }, m: [1, { b: true, a: false }] };
    const b = { m: [1, { a: false, b: true }], a: { c: 3, d: 2 }, z: 1 };
    assert.equal(canonicalizeJson(a), canonicalizeJson(b));
  });

  it("signs and verifies all real compiled circuit artifacts in frontend/public/circuits", () => {
    const { privateKeyHex, publicKeyHex } = generateEd25519KeypairHex();
    assert.equal(deriveEd25519PublicKeyHex(privateKeyHex), publicKeyHex);

    const payload = buildCircuitArtifactManifestPayload({
      circuitsDir: REAL_CIRCUITS_DIR,
      release: "v1.0.0",
      keyId: "ci-test-key",
    });

    assert.ok(Object.keys(payload.artifacts).length >= 7, "expected compiled circuit artifacts");
    assert.ok(payload.artifacts.kyc, "expected kyc circuit entry");
    assert.match(payload.artifacts.kyc.sha256, /^[0-9a-f]{64}$/);

    const signed = signCircuitArtifactManifest(payload, privateKeyHex);
    const verified = verifyCircuitArtifactManifest({
      signedManifest: signed,
      publicKeyHex,
      circuitsDir: REAL_CIRCUITS_DIR,
    });

    assert.equal(verified.valid, true, `unexpected errors: ${verified.errors.join("; ")}`);
    assert.equal(verified.verifiedCount, Object.keys(payload.artifacts).length);
  });

  it("detects on-disk artifact tampering and invalid signatures", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stellarcred-manifest-"));
    try {
      const circuitPath = path.join(tmpDir, "kyc.json");
      fs.writeFileSync(circuitPath, JSON.stringify({ bytecode: "valid", circuit_version: "1.0.0" }));

      const { privateKeyHex, publicKeyHex } = generateEd25519KeypairHex();
      const payload = buildCircuitArtifactManifestPayload({ circuitsDir: tmpDir });
      const signed = signCircuitArtifactManifest(payload, privateKeyHex);

      // Tamper with the file on disk (same byte length)
      fs.writeFileSync(circuitPath, JSON.stringify({ bytecode: "EVIL!", circuit_version: "1.0.0" }));

      const tamperedCheck = verifyCircuitArtifactManifest({
        signedManifest: signed,
        publicKeyHex,
        circuitsDir: tmpDir,
      });
      assert.equal(tamperedCheck.valid, false);
      assert.ok(tamperedCheck.errors.some((e) => e.includes("SHA-256 mismatch")));

      // Verify wrong public key fails signature verification
      const otherKey = generateEd25519KeypairHex();
      const wrongKeyCheck = verifyCircuitArtifactManifest({
        signedManifest: signed,
        publicKeyHex: otherKey.publicKeyHex,
        circuitsDir: tmpDir,
      });
      assert.equal(wrongKeyCheck.valid, false);
      assert.ok(wrongKeyCheck.errors.some((e) => e.includes("signature verification failed")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

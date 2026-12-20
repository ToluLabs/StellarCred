#!/usr/bin/env node

/**
 * Signed Circuit Artifact Manifest Generator & Verifier (#1094).
 *
 * Scans downloadable circuit artifacts (compiled Noir JSONs and optional
 * proving/verification keys), computes SHA-256 digests and byte sizes, and
 * emits an Ed25519-signed JSON manifest that browser/worker clients verify
 * before executing downloaded artifacts.
 *
 * Usage:
 *   node scripts/sign-circuit-manifest.mjs sign \
 *     --circuits-dir frontend/public/circuits \
 *     --out frontend/public/circuits/manifest.signed.json \
 *     --key-id release-2026-v1 \
 *     --private-key-hex <64-hex-seed>
 *
 *   node scripts/sign-circuit-manifest.mjs verify \
 *     --manifest frontend/public/circuits/manifest.signed.json \
 *     --circuits-dir frontend/public/circuits \
 *     --public-key-hex <64-hex-pubkey>
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..");

// PKCS#8 DER prefix for a 32-byte raw Ed25519 private seed (RFC 8410)
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
// SPKI DER prefix for a 32-byte raw Ed25519 public key (RFC 8410)
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Deterministic canonical JSON serializer (sorted object keys recursively) so
 * Node.js signing and browser/worker verification hash identical UTF-8 bytes.
 */
export function canonicalizeJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalizeJson(item)).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalizeJson(value[key])}`);
  }
  return "{" + entries.join(",") + "}";
}

export function generateEd25519KeypairHex() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" });
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKeyHex: privDer.subarray(privDer.length - 32).toString("hex"),
    publicKeyHex: pubDer.subarray(pubDer.length - 32).toString("hex"),
  };
}

function importEd25519PrivateKey(privateKeyHex) {
  const seed = Buffer.from(privateKeyHex.replace(/^0x/, ""), "hex");
  if (seed.length !== 32) {
    throw new Error(`Ed25519 private key seed must be 32 bytes (64 hex chars), got ${seed.length}`);
  }
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
}

function importEd25519PublicKey(publicKeyHex) {
  const pub = Buffer.from(publicKeyHex.replace(/^0x/, ""), "hex");
  if (pub.length !== 32) {
    throw new Error(`Ed25519 public key must be 32 bytes (64 hex chars), got ${pub.length}`);
  }
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, pub]),
    format: "der",
    type: "spki",
  });
}

export function deriveEd25519PublicKeyHex(privateKeyHex) {
  const privKey = importEd25519PrivateKey(privateKeyHex);
  const pubKey = crypto.createPublicKey(privKey);
  const pubDer = pubKey.export({ format: "der", type: "spki" });
  return pubDer.subarray(pubDer.length - 32).toString("hex");
}

/**
 * Builds the unsigned manifest payload from all downloadable circuit JSON files
 * in `circuitsDir` (excluding any existing `manifest*.json` files).
 */
export function buildCircuitArtifactManifestPayload({
  circuitsDir,
  release = "v1.0.0",
  keyId = "stellarcred-circuits-v1",
  generatedAt = new Date().toISOString(),
  extraArtifacts = [],
}) {
  if (!fs.existsSync(circuitsDir)) {
    throw new Error(`Circuits directory not found: ${circuitsDir}`);
  }

  const artifacts = {};
  const entries = fs
    .readdirSync(circuitsDir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("manifest"))
    .sort();

  for (const filename of entries) {
    const fullPath = path.join(circuitsDir, filename);
    const bytes = fs.readFileSync(fullPath);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");

    let circuitVersion;
    let vkVersion;
    try {
      const parsed = JSON.parse(bytes.toString("utf8"));
      if (typeof parsed.circuit_version === "string") circuitVersion = parsed.circuit_version;
      if (typeof parsed.circuit_vk_version === "number") vkVersion = parsed.circuit_vk_version;
    } catch {
      // Non-JSON or binary artifact — hash and size still recorded.
    }

    const artifactName = filename.replace(/\.json$/, "");
    artifacts[artifactName] = {
      path: `/circuits/${filename}`,
      sha256,
      size: bytes.length,
      ...(circuitVersion !== undefined ? { circuitVersion } : {}),
      ...(vkVersion !== undefined ? { vkVersion } : {}),
    };
  }

  for (const extra of extraArtifacts) {
    const bytes = fs.readFileSync(extra.filePath);
    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    artifacts[extra.name] = {
      path: extra.publicPath,
      sha256,
      size: bytes.length,
    };
  }

  return {
    schemaVersion: "1.0.0",
    release,
    generatedAt,
    algorithm: "Ed25519",
    keyId,
    artifacts,
  };
}

/**
 * Signs a circuit artifact manifest payload with an Ed25519 private key seed.
 */
export function signCircuitArtifactManifest(payload, privateKeyHex) {
  const privKey = importEd25519PrivateKey(privateKeyHex);
  const canonicalBytes = Buffer.from(canonicalizeJson(payload), "utf8");
  const signature = crypto.sign(null, canonicalBytes, privKey);
  return {
    payload,
    signature: signature.toString("hex"),
  };
}

/**
 * Verifies a signed circuit artifact manifest's Ed25519 signature and
 * optionally validates all on-disk files in `circuitsDir`.
 */
export function verifyCircuitArtifactManifest({
  signedManifest,
  publicKeyHex,
  circuitsDir,
}) {
  const errors = [];

  if (!signedManifest || typeof signedManifest !== "object" || !signedManifest.payload) {
    return { valid: false, errors: ["Invalid signed manifest structure."], verifiedCount: 0 };
  }

  const { payload, signature } = signedManifest;
  if (typeof signature !== "string" || !/^[0-9a-f]{128}$/i.test(signature)) {
    return { valid: false, errors: ["Invalid Ed25519 signature encoding."], verifiedCount: 0 };
  }

  try {
    const pubKey = importEd25519PublicKey(publicKeyHex);
    const canonicalBytes = Buffer.from(canonicalizeJson(payload), "utf8");
    const sigBytes = Buffer.from(signature, "hex");
    const ok = crypto.verify(null, canonicalBytes, pubKey, sigBytes);
    if (!ok) {
      errors.push("Ed25519 signature verification failed for manifest payload.");
      return { valid: false, errors, verifiedCount: 0 };
    }
  } catch (err) {
    return {
      valid: false,
      errors: [`Signature verification error: ${err.message}`],
      verifiedCount: 0,
    };
  }

  let verifiedCount = 0;
  if (circuitsDir) {
    const artifacts = payload.artifacts || {};
    for (const [name, entry] of Object.entries(artifacts)) {
      const basename = path.basename(entry.path);
      const filePath = path.join(circuitsDir, basename);
      if (!fs.existsSync(filePath)) {
        errors.push(`Missing artifact on disk: ${name} (${filePath})`);
        continue;
      }
      const bytes = fs.readFileSync(filePath);
      const actualSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      if (bytes.length !== entry.size) {
        errors.push(`Size mismatch for ${name}: expected ${entry.size}, got ${bytes.length}`);
        continue;
      }
      if (actualSha256 !== entry.sha256) {
        errors.push(
          `SHA-256 mismatch for ${name}: expected ${entry.sha256}, got ${actualSha256}`,
        );
        continue;
      }
      verifiedCount++;
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    verifiedCount,
  };
}

function parseCli(argv) {
  const cmd = argv[0];
  const opts = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--") && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      opts[arg.slice(2)] = argv[++i];
    } else if (arg.startsWith("--")) {
      opts[arg.slice(2)] = true;
    }
  }
  return { cmd, opts };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { cmd, opts } = parseCli(process.argv.slice(2));
  const circuitsDir = path.resolve(
    opts["circuits-dir"] || path.join(DEFAULT_ROOT, "frontend", "public", "circuits"),
  );

  if (cmd === "keygen") {
    const kp = generateEd25519KeypairHex();
    console.log(JSON.stringify(kp, null, 2));
    process.exit(0);
  }

  if (cmd === "sign") {
    const privateKeyHex = opts["private-key-hex"] || process.env.CIRCUIT_MANIFEST_SIGNING_KEY;
    if (!privateKeyHex) {
      console.error("Missing --private-key-hex or CIRCUIT_MANIFEST_SIGNING_KEY env var.");
      process.exit(1);
    }
    const outPath = path.resolve(
      opts.out || path.join(circuitsDir, "manifest.signed.json"),
    );
    const payload = buildCircuitArtifactManifestPayload({
      circuitsDir,
      release: opts.release || "v1.0.0",
      keyId: opts["key-id"] || "stellarcred-circuits-v1",
    });
    const signed = signCircuitArtifactManifest(payload, privateKeyHex);
    fs.writeFileSync(outPath, JSON.stringify(signed, null, 2) + "\n", "utf8");
    console.log(
      `[OK] Signed manifest for ${Object.keys(payload.artifacts).length} circuit artifacts -> ${outPath}`,
    );
    console.log(`Public key (hex): ${deriveEd25519PublicKeyHex(privateKeyHex)}`);
    process.exit(0);
  }

  if (cmd === "verify") {
    const manifestPath = path.resolve(
      opts.manifest || path.join(circuitsDir, "manifest.signed.json"),
    );
    const publicKeyHex = opts["public-key-hex"] || process.env.CIRCUIT_MANIFEST_PUBLIC_KEY;
    if (!publicKeyHex) {
      console.error("Missing --public-key-hex or CIRCUIT_MANIFEST_PUBLIC_KEY env var.");
      process.exit(1);
    }
    const signedManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const result = verifyCircuitArtifactManifest({
      signedManifest,
      publicKeyHex,
      circuitsDir,
    });
    if (!result.valid) {
      console.error(`[FAILED] Manifest verification failed:`);
      for (const e of result.errors) console.error(` - ${e}`);
      process.exit(1);
    }
    console.log(`[OK] Verified signature and ${result.verifiedCount} circuit artifacts.`);
    process.exit(0);
  }

  console.error("Usage: node scripts/sign-circuit-manifest.mjs <keygen|sign|verify> [options]");
  process.exit(1);
}

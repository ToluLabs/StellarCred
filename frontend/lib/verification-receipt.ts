// Cryptographically verifiable compliance receipt (JSON-LD + detached JWS)
// for zero-knowledge proof verifications on Stellar (Issue #1050).
//
// Uses standard WebCrypto (`globalThis.crypto.subtle`) so signing and
// verification run identically in modern browsers, Web Workers, Edge runtimes,
// and Node.js 20+ with zero native or third-party dependencies.

import { CONTRACTS, EXPLORER_TX, NETWORK } from "./stellar";

export type ReceiptSignatureAlgorithm = "Ed25519" | "ECDSA-P256-SHA256";

export interface ReceiptSigningKeyPair {
  algorithm: ReceiptSignatureAlgorithm;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeyJwk: JsonWebKey;
  verificationMethod: string;
}

export interface VerificationReceiptInput {
  /** Stellar transaction hash (64-char hex) or synthetic on-chain read anchor. */
  transactionHash: string;
  /** Verification timestamp (ISO-8601 string, Unix seconds, or Unix ms). */
  timestamp?: string | number | Date;
  /** Public inputs to the ZK verifier (raw 32-byte chunks, hex strings, or hex blob). */
  publicInputs: Uint8Array | readonly string[] | string;
  /** Explicit schema URI; auto-derived from credentialType + circuit version if omitted. */
  schemaReference?: string;
  credentialType: string;
  claim?: string;
  holder: string;
  issuerId?: string;
  circuitVersion?: string;
  circuitVkVersion?: number;
  network?: string;
  proofRegistryContract?: string;
  verifierName?: string;
  verifierId?: string;
}

export interface VerificationReceiptProof {
  type: "JsonWebSignature2020";
  algorithm: ReceiptSignatureAlgorithm;
  created: string;
  proofPurpose: "assertionMethod";
  verificationMethod: string;
  publicKeyJwk: JsonWebKey;
  payloadSha256: string;
  jws: string;
  signatureValue: string;
}

export interface UnsignedVerificationReceiptJsonLd {
  "@context": readonly [
    "https://www.w3.org/2018/credentials/v1",
    "https://w3id.org/security/suites/jws-2020/v1",
    "https://stellarcred.xyz/contexts/verification-receipt/v1",
  ];
  id: string;
  type: readonly ["VerifiableVerificationReceipt", "ComplianceVerificationRecord"];
  issuanceDate: string;
  timestamp: string;
  transactionHash: string;
  schemaReference: string;
  publicInputs: string[];
  verifier: {
    id: string;
    name: string;
    network: string;
    proofRegistryContract?: string;
  };
  credentialSchema: {
    id: string;
    type: "JsonSchemaValidator2018";
    credentialType: string;
    circuitVersion: string;
    vkVersion: number;
  };
  verificationEvidence: {
    transactionHash: string;
    explorerUrl?: string;
    timestamp: string;
    holder: string;
    issuerId?: string;
    claim?: string;
    schemaReference: string;
    publicInputs: string[];
    publicInputsSha256: string;
  };
}

export interface VerificationReceiptJsonLd extends UnsignedVerificationReceiptJsonLd {
  proof: VerificationReceiptProof;
}

export interface ReceiptVerificationOutcome {
  valid: boolean;
  reason?: string;
  payloadSha256?: string;
  keyFingerprint?: string;
}

export const RECEIPT_CONTEXTS = [
  "https://www.w3.org/2018/credentials/v1",
  "https://w3id.org/security/suites/jws-2020/v1",
  "https://stellarcred.xyz/contexts/verification-receipt/v1",
] as const;

export function buildSchemaReference(
  credentialType: string,
  circuitVersion = "1.0.0",
  vkVersion = 1,
): string {
  const safeType = encodeURIComponent(credentialType.trim() || "unknown");
  const safeVersion = encodeURIComponent(circuitVersion.trim() || "1.0.0");
  return `https://stellarcred.xyz/schemas/credentials/${safeType}/v${safeVersion}#vk-${vkVersion}`;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBytes(b64u: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(b64u)) throw new Error("Invalid base64url characters");
  const padded = b64u.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((b64u.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Deterministic RFC 8785-style canonical JSON serialization (sorted object keys). */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalizeJson(item)).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalizeJson(obj[k])).join(",") +
    "}"
  );
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === "string" ? encoder.encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

export function normalizeTimestamp(raw?: string | number | Date): string {
  if (raw === undefined) return new Date().toISOString();
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) throw new Error("Invalid Date timestamp");
    return raw.toISOString();
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) throw new Error("Invalid numeric timestamp");
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Invalid ISO timestamp: ${raw}`);
  return parsed.toISOString();
}

export function normalizePublicInputs(raw: Uint8Array | readonly string[] | string): string[] {
  if (raw instanceof Uint8Array) {
    if (raw.length === 0) return [];
    if (raw.length % 32 === 0) {
      const elements: string[] = [];
      for (let offset = 0; offset < raw.length; offset += 32) {
        elements.push("0x" + bytesToHex(raw.subarray(offset, offset + 32)));
      }
      return elements;
    }
    return ["0x" + bytesToHex(raw)];
  }
  if (Array.isArray(raw)) {
    return raw.map((entry) => {
      const trimmed = String(entry).trim();
      if (!trimmed) throw new Error("Empty public input entry");
      return trimmed.startsWith("0x") ? trimmed.toLowerCase() : trimmed;
    });
  }
  const str = String(raw).trim();
  if (!str) return [];
  const hexBody = str.startsWith("0x") ? str.slice(2) : null;
  if (hexBody && hexBody.length > 0 && hexBody.length % 64 === 0 && /^[0-9a-f]+$/i.test(hexBody)) {
    const elements: string[] = [];
    for (let i = 0; i < hexBody.length; i += 64) {
      elements.push("0x" + hexBody.slice(i, i + 64).toLowerCase());
    }
    return elements;
  }
  return [str];
}

function sanitizePublicJwk(jwk: JsonWebKey, alg: ReceiptSignatureAlgorithm): JsonWebKey {
  if (alg === "Ed25519") {
    return { crv: "Ed25519", kty: "OKP", x: jwk.x };
  }
  return { crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y };
}

export function buildDidJwkVerificationMethod(publicKeyJwk: JsonWebKey): string {
  const canonical = canonicalizeJson(publicKeyJwk);
  return `did:jwk:${bytesToBase64Url(encoder.encode(canonical))}#0`;
}

let _sessionKeyPairPromise: Promise<ReceiptSigningKeyPair> | null = null;

export async function generateReceiptSigningKeyPair(
  preferredAlgorithm: ReceiptSignatureAlgorithm = "Ed25519",
): Promise<ReceiptSigningKeyPair> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto SubtleCrypto is required to sign verification receipts");

  if (preferredAlgorithm === "Ed25519") {
    try {
      const kp = (await subtle.generateKey({ name: "Ed25519" }, true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair;
      const rawJwk = await subtle.exportKey("jwk", kp.publicKey);
      const publicKeyJwk = sanitizePublicJwk(rawJwk, "Ed25519");
      return {
        algorithm: "Ed25519",
        privateKey: kp.privateKey,
        publicKey: kp.publicKey,
        publicKeyJwk,
        verificationMethod: buildDidJwkVerificationMethod(publicKeyJwk),
      };
    } catch {
      // Fallback to ECDSA P-256 on runtimes without Ed25519 WebCrypto support.
    }
  }

  const kp = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const rawJwk = await subtle.exportKey("jwk", kp.publicKey);
  const publicKeyJwk = sanitizePublicJwk(rawJwk, "ECDSA-P256-SHA256");
  return {
    algorithm: "ECDSA-P256-SHA256",
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    publicKeyJwk,
    verificationMethod: buildDidJwkVerificationMethod(publicKeyJwk),
  };
}

export function getOrCreateSessionReceiptKeyPair(): Promise<ReceiptSigningKeyPair> {
  if (!_sessionKeyPairPromise) {
    _sessionKeyPairPromise = generateReceiptSigningKeyPair("Ed25519");
  }
  return _sessionKeyPairPromise;
}

export async function buildUnsignedVerificationReceipt(
  input: VerificationReceiptInput,
): Promise<UnsignedVerificationReceiptJsonLd> {
  const txHash = input.transactionHash.trim();
  if (!txHash) throw new Error("transactionHash is required for a verification receipt");
  const holder = input.holder.trim();
  if (!holder) throw new Error("holder is required for a verification receipt");
  const timestamp = normalizeTimestamp(input.timestamp);
  const publicInputs = normalizePublicInputs(input.publicInputs);
  const circuitVersion = input.circuitVersion ?? "1.0.0";
  const vkVersion = input.circuitVkVersion ?? 1;
  const schemaReference =
    input.schemaReference?.trim() ||
    buildSchemaReference(input.credentialType, circuitVersion, vkVersion);
  const network = input.network ?? NETWORK;
  const proofRegistry = input.proofRegistryContract ?? (CONTRACTS.proofRegistry || undefined);
  const publicInputsSha256 = "0x" + (await sha256Hex(canonicalizeJson(publicInputs)));
  const receiptSeed = `${txHash}|${timestamp}|${holder}|${schemaReference}|${publicInputsSha256}`;
  const idHash = await sha256Hex(receiptSeed);
  const isStellarTxHash = /^[0-9a-f]{64}$/i.test(txHash);

  return {
    "@context": RECEIPT_CONTEXTS,
    id: `urn:stellarcred:receipt:${idHash.slice(0, 32)}`,
    type: ["VerifiableVerificationReceipt", "ComplianceVerificationRecord"],
    issuanceDate: timestamp,
    timestamp,
    transactionHash: txHash,
    schemaReference,
    publicInputs,
    verifier: {
      id: input.verifierId ?? `urn:stellar:${network}:verifier`,
      name: input.verifierName ?? "StellarCred On-Chain Verifier",
      network,
      ...(proofRegistry ? { proofRegistryContract: proofRegistry } : {}),
    },
    credentialSchema: {
      id: schemaReference,
      type: "JsonSchemaValidator2018",
      credentialType: input.credentialType,
      circuitVersion,
      vkVersion,
    },
    verificationEvidence: {
      transactionHash: txHash,
      ...(isStellarTxHash ? { explorerUrl: EXPLORER_TX(txHash) } : {}),
      timestamp,
      holder,
      ...(input.issuerId ? { issuerId: input.issuerId } : {}),
      ...(input.claim ? { claim: input.claim } : {}),
      schemaReference,
      publicInputs,
      publicInputsSha256,
    },
  };
}

function jwsHeaderForAlgorithm(alg: ReceiptSignatureAlgorithm): string {
  const jwsAlg = alg === "Ed25519" ? "EdDSA" : "ES256";
  return bytesToBase64Url(encoder.encode(canonicalizeJson({ alg: jwsAlg, b64: true })));
}

export async function createSignedVerificationReceipt(
  input: VerificationReceiptInput,
  keyPair?: ReceiptSigningKeyPair,
): Promise<VerificationReceiptJsonLd> {
  const signer = keyPair ?? (await getOrCreateSessionReceiptKeyPair());
  const unsignedReceipt = await buildUnsignedVerificationReceipt(input);
  const canonicalPayload = canonicalizeJson(unsignedReceipt);
  const payloadBytes = encoder.encode(canonicalPayload);
  const payloadSha256 = await sha256Hex(payloadBytes);

  const headerB64 = jwsHeaderForAlgorithm(signer.algorithm);
  const payloadB64 = bytesToBase64Url(payloadBytes);
  const signingInput = encoder.encode(`${headerB64}.${payloadB64}`);

  const signParams =
    signer.algorithm === "Ed25519"
      ? { name: "Ed25519" }
      : { name: "ECDSA", hash: { name: "SHA-256" } };

  const sigBuffer = await globalThis.crypto.subtle.sign(signParams, signer.privateKey, signingInput);
  const sigBytes = new Uint8Array(sigBuffer);

  return {
    ...unsignedReceipt,
    proof: {
      type: "JsonWebSignature2020",
      algorithm: signer.algorithm,
      created: unsignedReceipt.timestamp,
      proofPurpose: "assertionMethod",
      verificationMethod: signer.verificationMethod,
      publicKeyJwk: signer.publicKeyJwk,
      payloadSha256,
      jws: `${headerB64}..${bytesToBase64Url(sigBytes)}`,
      signatureValue: bytesToHex(sigBytes),
    },
  };
}

export async function verifyVerificationReceipt(
  receipt: VerificationReceiptJsonLd,
): Promise<ReceiptVerificationOutcome> {
  try {
    if (!receipt || typeof receipt !== "object" || !receipt.proof) {
      return { valid: false, reason: "Missing receipt or cryptographic proof block" };
    }
    const { proof, ...unsignedCandidate } = receipt;
    const ev = unsignedCandidate.verificationEvidence;
    if (!unsignedCandidate.transactionHash || !unsignedCandidate.timestamp || !ev) {
      return { valid: false, reason: "Missing required receipt metadata" };
    }
    if (
      unsignedCandidate.transactionHash !== ev.transactionHash ||
      unsignedCandidate.timestamp !== ev.timestamp ||
      unsignedCandidate.schemaReference !== ev.schemaReference ||
      unsignedCandidate.credentialSchema?.id !== unsignedCandidate.schemaReference ||
      canonicalizeJson(unsignedCandidate.publicInputs) !== canonicalizeJson(ev.publicInputs)
    ) {
      return { valid: false, reason: "Inconsistent top-level and evidence receipt fields" };
    }
    const expectedInputsHash = "0x" + (await sha256Hex(canonicalizeJson(ev.publicInputs)));
    if (!constantTimeEqualHex(expectedInputsHash, ev.publicInputsSha256)) {
      return { valid: false, reason: "publicInputsSha256 mismatch" };
    }
    if (!proof.publicKeyJwk || "d" in proof.publicKeyJwk) {
      return { valid: false, reason: "Invalid or private key material in publicKeyJwk" };
    }
    const expectedDid = buildDidJwkVerificationMethod(proof.publicKeyJwk);
    if (proof.verificationMethod !== expectedDid) {
      return { valid: false, reason: "verificationMethod does not match publicKeyJwk" };
    }
    const canonicalPayload = canonicalizeJson(unsignedCandidate);
    const payloadBytes = encoder.encode(canonicalPayload);
    const computedSha256 = await sha256Hex(payloadBytes);
    if (!constantTimeEqualHex(computedSha256, proof.payloadSha256.toLowerCase())) {
      return { valid: false, reason: "payloadSha256 digest mismatch" };
    }
    const jwsParts = proof.jws.split(".");
    if (jwsParts.length !== 3 || jwsParts[1] !== "") {
      return { valid: false, reason: "Malformed detached JWS" };
    }
    const headerJson = JSON.parse(decoder.decode(base64UrlToBytes(jwsParts[0]))) as {
      alg?: string;
    };
    const expectedJwsAlg = proof.algorithm === "Ed25519" ? "EdDSA" : "ES256";
    if (headerJson.alg !== expectedJwsAlg) {
      return { valid: false, reason: "JWS header algorithm mismatch" };
    }
    const jwsSigBytes = base64UrlToBytes(jwsParts[2]);
    if (!constantTimeEqualHex(bytesToHex(jwsSigBytes), proof.signatureValue.toLowerCase())) {
      return { valid: false, reason: "Detached JWS signature does not match signatureValue" };
    }
    const importAlg =
      proof.algorithm === "Ed25519"
        ? { name: "Ed25519" }
        : { name: "ECDSA", namedCurve: "P-256" };
    const verifyAlg =
      proof.algorithm === "Ed25519"
        ? { name: "Ed25519" }
        : { name: "ECDSA", hash: { name: "SHA-256" } };
    const pubKey = await globalThis.crypto.subtle.importKey(
      "jwk",
      proof.publicKeyJwk,
      importAlg,
      false,
      ["verify"],
    );
    const signingInput = encoder.encode(`${jwsParts[0]}.${bytesToBase64Url(payloadBytes)}`);
    const ok = await globalThis.crypto.subtle.verify(
      verifyAlg,
      pubKey,
      jwsSigBytes as BufferSource,
      signingInput,
    );
    if (!ok) return { valid: false, reason: "Cryptographic signature verification failed" };
    const keyFingerprint = (await sha256Hex(canonicalizeJson(proof.publicKeyJwk))).slice(0, 16);
    return { valid: true, payloadSha256: computedSha256, keyFingerprint };
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : "Unexpected receipt verification error",
    };
  }
}

export function serializeVerificationReceiptJsonLd(receipt: VerificationReceiptJsonLd): string {
  return JSON.stringify(receipt, null, 2);
}

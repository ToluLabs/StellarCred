// Server-side only — never shipped to the browser.
if (typeof window !== "undefined") {
  throw new Error(
    "lib/issuer-signer-plugins.ts is server-only and must not be imported from client code.",
  );
}

/**
 * Pluggable enterprise signing backends for StellarCred issuer private keys
 * (Issue #1084):
 *   - AWS Key Management Service (KMS) asymmetric secp256k1 (`ECC_SECG_P256K1`)
 *     via AWS Signature Version 4 (SigV4) and native `fetch`
 *   - HashiCorp Vault Transit secrets engine via HTTP API and native `fetch`
 *   - Local development fallback signer (for dev/test only)
 *
 * Zero external runtime dependencies: uses Node's built-in `node:crypto`,
 * native `fetch`, and pure-TypeScript ASN.1 DER / X.509 SPKI parsing with
 * BIP-62 / EIP-2 low-S canonicalization required by Noir's in-circuit
 * `std::ecdsa_secp256k1::verify_signature`.
 *
 * Security invariants:
 *   - When using `AwsKmsSigner` or `HashiCorpVaultTransitSigner`, the issuer's
 *     secp256k1 private key NEVER leaves the KMS/HSM and NEVER exists in
 *     plaintext Node.js memory.
 *   - Auth secrets (AWS secret access key, session token, Vault token) are kept
 *     in ES private fields and are never serialized by `toJSON()` / `toString()`
 *     or included in thrown error messages or logs.
 */

import { createHash, createHmac } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import type { Secp256k1PublicKey, SigningBackend } from "@stellarcred/issuer";
import { logger, stripSensitiveFields } from "./logger";

export type { Secp256k1PublicKey, SigningBackend };

export type IssuerSignerProvider = "aws-kms" | "vault-transit" | "local";

export interface IssuerSigningPlugin extends SigningBackend {
  readonly provider: IssuerSignerProvider;
  readonly keyId: string;
  getPublicKey(): Promise<Secp256k1PublicKey>;
  signDigest(digest: Uint8Array): Promise<Uint8Array>;
  healthCheck(): Promise<boolean>;
}

// -----------------------------------------------------------------------------
// secp256k1 field/curve constants & ASN.1 DER / SPKI helpers
// -----------------------------------------------------------------------------

const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;
// (P + 1) / 4 for modular square root on secp256k1 (since P === 3 mod 4).
const SECP256K1_SQRT_EXP = (SECP256K1_P + 1n) >> 2n;

// OID 1.2.840.10045.2.1 (ecPublicKey)
const OID_EC_PUBLIC_KEY = Uint8Array.from([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]);
// OID 1.3.132.0.10 (secp256k1)
const OID_SECP256K1 = Uint8Array.from([0x2b, 0x81, 0x04, 0x00, 0x0a]);

function bytesToBigInt(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = 0; i < bytes.length; i++) {
    result = (result << 8n) | BigInt(bytes[i]);
  }
  return result;
}

function bigIntToBe32(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function assertPointOnSecp256k1(x: bigint, y: bigint): void {
  if (x <= 0n || x >= SECP256K1_P || y <= 0n || y >= SECP256K1_P) {
    throw new Error("secp256k1 public key coordinates out of field range");
  }
  const lhs = (y * y) % SECP256K1_P;
  const rhs = (modPow(x, 3n, SECP256K1_P) + 7n) % SECP256K1_P;
  if (lhs !== rhs) {
    throw new Error("Public key point does not lie on the secp256k1 curve");
  }
}

function decompressSecp256k1Point(compressed: Uint8Array): Secp256k1PublicKey {
  if (compressed.length !== 33 || (compressed[0] !== 0x02 && compressed[0] !== 0x03)) {
    throw new Error("Invalid compressed secp256k1 public key");
  }
  const x = bytesToBigInt(compressed.subarray(1, 33));
  if (x <= 0n || x >= SECP256K1_P) {
    throw new Error("Compressed secp256k1 X coordinate out of range");
  }
  const rhs = (modPow(x, 3n, SECP256K1_P) + 7n) % SECP256K1_P;
  let y = modPow(rhs, SECP256K1_SQRT_EXP, SECP256K1_P);
  if ((y * y) % SECP256K1_P !== rhs) {
    throw new Error("Compressed public key does not lie on secp256k1");
  }
  const wantOdd = compressed[0] === 0x03;
  const isOdd = (y & 1n) === 1n;
  if (wantOdd !== isOdd) {
    y = SECP256K1_P - y;
  }
  assertPointOnSecp256k1(x, y);
  return { x: Array.from(bigIntToBe32(x)), y: Array.from(bigIntToBe32(y)) };
}

function readDerLength(buf: Uint8Array, offset: number): { length: number; nextOffset: number } {
  if (offset >= buf.length) {
    throw new Error("Malformed DER: unexpected end of input reading length");
  }
  const first = buf[offset];
  if (first < 0x80) {
    return { length: first, nextOffset: offset + 1 };
  }
  const numBytes = first & 0x7f;
  if (numBytes === 0 || numBytes > 4 || offset + 1 + numBytes > buf.length) {
    throw new Error("Malformed DER: invalid indefinite or truncated length");
  }
  let length = 0;
  for (let i = 0; i < numBytes; i++) {
    length = (length << 8) | buf[offset + 1 + i];
  }
  return { length, nextOffset: offset + 1 + numBytes };
}

function readDerTlv(
  buf: Uint8Array,
  offset: number,
  expectedTag: number,
): { value: Uint8Array; nextOffset: number } {
  if (offset >= buf.length || buf[offset] !== expectedTag) {
    throw new Error(
      `Malformed DER: expected tag 0x${expectedTag.toString(16)} at offset ${offset}`,
    );
  }
  const { length, nextOffset } = readDerLength(buf, offset + 1);
  const end = nextOffset + length;
  if (end > buf.length) {
    throw new Error("Malformed DER: element length exceeds buffer bounds");
  }
  return { value: buf.subarray(nextOffset, end), nextOffset: end };
}

/**
 * Normalizes a `(r, s)` secp256k1 ECDSA signature pair to canonical low-S form
 * (`1 <= s <= N / 2`) and encodes it as 64-byte compact `r || s`.
 */
export function normalizeLowSSignature(r: bigint, s: bigint): Uint8Array {
  if (r <= 0n || r >= SECP256K1_N || s <= 0n || s >= SECP256K1_N) {
    throw new Error("Invalid ECDSA signature scalar: r or s out of secp256k1 order range");
  }
  const normalizedS = s > SECP256K1_HALF_N ? SECP256K1_N - s : s;
  const out = new Uint8Array(64);
  out.set(bigIntToBe32(r), 0);
  out.set(bigIntToBe32(normalizedS), 32);
  return out;
}

/**
 * Normalizes a 64-byte raw `r || s` signature into canonical low-S form.
 */
export function normalizeCompactSignature(raw64: Uint8Array): Uint8Array {
  if (raw64.length !== 64) {
    throw new Error(`Expected 64-byte compact ECDSA signature, got ${raw64.length} bytes`);
  }
  const r = bytesToBigInt(raw64.subarray(0, 32));
  const s = bytesToBigInt(raw64.subarray(32, 64));
  return normalizeLowSSignature(r, s);
}

/**
 * Parses an ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }` ECDSA signature
 * (as returned by AWS KMS and HashiCorp Vault Transit) into a canonical
 * low-S 64-byte `r || s` signature suitable for Noir `verify_signature`.
 */
export function parseDerEcdsaSignature(der: Uint8Array): Uint8Array {
  const seq = readDerTlv(der, 0, 0x30);
  if (seq.nextOffset !== der.length) {
    throw new Error("Malformed DER signature: trailing bytes after SEQUENCE");
  }
  const rTlv = readDerTlv(seq.value, 0, 0x02);
  const sTlv = readDerTlv(seq.value, rTlv.nextOffset, 0x02);
  if (sTlv.nextOffset !== seq.value.length) {
    throw new Error("Malformed DER signature: trailing bytes inside SEQUENCE");
  }

  const parsePositiveInt = (bytes: Uint8Array): bigint => {
    if (bytes.length === 0) throw new Error("Malformed DER INTEGER: empty");
    if ((bytes[0] & 0x80) !== 0) throw new Error("Malformed DER INTEGER: negative value");
    let slice = bytes;
    if (slice.length > 1 && slice[0] === 0x00) {
      slice = slice.subarray(1);
    }
    if (slice.length > 32) {
      throw new Error(`Malformed DER INTEGER: scalar exceeds 32 bytes (${slice.length})`);
    }
    return bytesToBigInt(slice);
  };

  return normalizeLowSSignature(parsePositiveInt(rTlv.value), parsePositiveInt(sTlv.value));
}

/**
 * Encodes a 64-byte compact `r || s` signature as ASN.1 DER `SEQUENCE { r, s }`.
 */
export function encodeDerEcdsaSignature(compact64: Uint8Array): Uint8Array {
  if (compact64.length !== 64) {
    throw new Error(`Expected 64-byte compact signature, got ${compact64.length}`);
  }
  const encodeInt = (be32: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < be32.length - 1 && be32[start] === 0x00) {
      start++;
    }
    const trimmed = be32.subarray(start);
    const needsPad = (trimmed[0] & 0x80) !== 0;
    const len = trimmed.length + (needsPad ? 1 : 0);
    const out = new Uint8Array(2 + len);
    out[0] = 0x02;
    out[1] = len;
    if (needsPad) {
      out[2] = 0x00;
      out.set(trimmed, 3);
    } else {
      out.set(trimmed, 2);
    }
    return out;
  };

  const rDer = encodeInt(compact64.subarray(0, 32));
  const sDer = encodeInt(compact64.subarray(32, 64));
  const bodyLen = rDer.length + sDer.length;
  const out = new Uint8Array(2 + bodyLen);
  out[0] = 0x30;
  out[1] = bodyLen;
  out.set(rDer, 2);
  out.set(sDer, 2 + rDer.length);
  return out;
}

/**
 * Parses an X.509 SubjectPublicKeyInfo (DER bytes, base64, or PEM) for a
 * secp256k1 key and returns its uncompressed `(x, y)` coordinates.
 * Rejects non-secp256k1 keys (such as P-256 or Ed25519) loudly.
 */
export function parseSpkiSecp256k1PublicKey(input: Uint8Array | string): Secp256k1PublicKey {
  let der: Uint8Array;
  if (typeof input === "string") {
    const cleaned = input
      .replace(/-----BEGIN PUBLIC KEY-----/g, "")
      .replace(/-----END PUBLIC KEY-----/g, "")
      .replace(/\s+/g, "");
    if (!cleaned) {
      throw new Error("Empty SPKI public key input");
    }
    der = Uint8Array.from(Buffer.from(cleaned, "base64"));
  } else {
    der = input;
  }

  const spki = readDerTlv(der, 0, 0x30);
  if (spki.nextOffset !== der.length) {
    throw new Error("Malformed SPKI: trailing bytes after outer SEQUENCE");
  }

  const algId = readDerTlv(spki.value, 0, 0x30);
  const algOid = readDerTlv(algId.value, 0, 0x06);
  const curveOid = readDerTlv(algId.value, algOid.nextOffset, 0x06);

  if (!bytesEqual(algOid.value, OID_EC_PUBLIC_KEY)) {
    throw new Error("Unsupported public key algorithm: expected ecPublicKey (1.2.840.10045.2.1)");
  }
  if (!bytesEqual(curveOid.value, OID_SECP256K1)) {
    throw new Error("Unsupported elliptic curve: expected secp256k1 (1.3.132.0.10)");
  }

  const bitString = readDerTlv(spki.value, algId.nextOffset, 0x03);
  if (bitString.value.length < 2 || bitString.value[0] !== 0x00) {
    throw new Error("Malformed SPKI BIT STRING: unexpected unused bit padding");
  }
  const pointBytes = bitString.value.subarray(1);

  if (pointBytes.length === 65 && pointBytes[0] === 0x04) {
    const xBytes = pointBytes.subarray(1, 33);
    const yBytes = pointBytes.subarray(33, 65);
    assertPointOnSecp256k1(bytesToBigInt(xBytes), bytesToBigInt(yBytes));
    return { x: Array.from(xBytes), y: Array.from(yBytes) };
  }
  if (pointBytes.length === 33 && (pointBytes[0] === 0x02 || pointBytes[0] === 0x03)) {
    return decompressSecp256k1Point(pointBytes);
  }

  throw new Error(
    `Unsupported secp256k1 public key encoding (${pointBytes.length} bytes, prefix 0x${pointBytes[0]?.toString(16) ?? "none"})`,
  );
}

/**
 * Encodes an uncompressed secp256k1 public key `(x, y)` into X.509 SPKI DER.
 */
export function encodeSpkiSecp256k1PublicKey(pub: Secp256k1PublicKey): Uint8Array {
  if (pub.x.length !== 32 || pub.y.length !== 32) {
    throw new Error("secp256k1 public key coordinates must be 32 bytes each");
  }
  const prefix = Uint8Array.from([
    0x30,
    0x56, // SEQUENCE (86 bytes)
    0x30,
    0x10, // SEQUENCE AlgorithmIdentifier (16 bytes)
    0x06,
    0x07,
    0x2a,
    0x86,
    0x48,
    0xce,
    0x3d,
    0x02,
    0x01, // ecPublicKey
    0x06,
    0x05,
    0x2b,
    0x81,
    0x04,
    0x00,
    0x0a, // secp256k1
    0x03,
    0x42,
    0x00, // BIT STRING (66 bytes, 0 unused bits)
    0x04, // uncompressed point prefix
  ]);
  const out = new Uint8Array(prefix.length + 64);
  out.set(prefix, 0);
  out.set(pub.x, prefix.length);
  out.set(pub.y, prefix.length + 32);
  return out;
}

// -----------------------------------------------------------------------------
// Shared HTTP helpers (timeout + bounded retry, never logging credentials)
// -----------------------------------------------------------------------------

function assertValidDigest(digest: Uint8Array): void {
  if (!(digest instanceof Uint8Array) || digest.length !== 32) {
    throw new Error(
      `Expected 32-byte commitment digest for signing, got ${digest?.length ?? 0} bytes`,
    );
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

// -----------------------------------------------------------------------------
// AWS KMS Signer Plugin (AWS SigV4 + KMS JSON-RPC 1.1 API, zero external deps)
// -----------------------------------------------------------------------------

export interface AwsKmsSignerOptions {
  keyId: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Custom KMS endpoint URL (e.g. VPC endpoint or LocalStack). */
  endpoint?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function buildAwsSigV4Headers(params: {
  url: URL;
  region: string;
  service: string;
  target: string;
  body: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  now?: Date;
}): Record<string, string> {
  const { url, region, service, target, body, accessKeyId, secretAccessKey, sessionToken } = params;
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const contentType = "application/x-amz-json-1.1";
  const payloadHash = sha256Hex(body);

  const canonicalHeaderMap: Record<string, string> = {
    "content-type": contentType,
    host: url.host,
    "x-amz-date": amzDate,
    "x-amz-target": target,
  };
  if (sessionToken) {
    canonicalHeaderMap["x-amz-security-token"] = sessionToken;
  }

  const sortedKeys = Object.keys(canonicalHeaderMap).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${canonicalHeaderMap[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");

  const canonicalUri = url.pathname || "/";
  const canonicalRequest = [
    "POST",
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const headers: Record<string, string> = {
    "Content-Type": contentType,
    Host: url.host,
    "X-Amz-Date": amzDate,
    "X-Amz-Target": target,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (sessionToken) {
    headers["X-Amz-Security-Token"] = sessionToken;
  }
  return headers;
}

/**
 * AWS KMS signing plugin for secp256k1 (`ECC_SECG_P256K1`) issuer keys.
 * Delegates raw 32-byte digest signing to `TrentService.Sign` (`MessageType: "DIGEST"`,
 * `SigningAlgorithm: "ECDSA_SHA_256"`) so private key material never leaves KMS.
 */
export class AwsKmsSigner implements IssuerSigningPlugin {
  readonly provider = "aws-kms" as const;
  readonly keyId: string;
  readonly region: string;
  readonly endpoint: string;

  #accessKeyId: string;
  #secretAccessKey: string;
  #sessionToken?: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private cachedPublicKey: Secp256k1PublicKey | null = null;

  constructor(options: AwsKmsSignerOptions) {
    if (!options.keyId?.trim()) {
      throw new Error("AwsKmsSigner requires a non-empty keyId (ARN, key ID, or alias)");
    }
    if (!options.region?.trim()) {
      throw new Error("AwsKmsSigner requires an AWS region");
    }
    if (!options.accessKeyId?.trim() || !options.secretAccessKey?.trim()) {
      throw new Error("AwsKmsSigner requires AWS credentials (accessKeyId and secretAccessKey)");
    }

    this.keyId = options.keyId.trim();
    this.region = options.region.trim();
    this.endpoint = (
      options.endpoint?.trim() || `https://kms.${this.region}.amazonaws.com`
    ).replace(/\/+$/, "");
    this.#accessKeyId = options.accessKeyId.trim();
    this.#secretAccessKey = options.secretAccessKey.trim();
    this.#sessionToken = options.sessionToken?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 2;
  }

  clearPublicKeyCache(): void {
    this.cachedPublicKey = null;
  }

  private async invokeKms<T>(target: string, payload: Record<string, unknown>): Promise<T> {
    const url = new URL(`${this.endpoint}/`);
    const body = JSON.stringify(payload);
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const headers = buildAwsSigV4Headers({
        url,
        region: this.region,
        service: "kms",
        target,
        body,
        accessKeyId: this.#accessKeyId,
        secretAccessKey: this.#secretAccessKey,
        sessionToken: this.#sessionToken,
      });

      try {
        const res = await fetchWithTimeout(
          url.toString(),
          { method: "POST", headers, body },
          this.timeoutMs,
        );

        if (res.ok) {
          return (await res.json()) as T;
        }

        let kmsErrorType = `HTTP_${res.status}`;
        try {
          const errJson = (await res.json()) as { __type?: string; message?: string };
          if (errJson.__type) {
            kmsErrorType = errJson.__type.split("#").pop() ?? kmsErrorType;
          }
        } catch {
          // Ignore non-JSON error body
        }

        lastError = new Error(`AWS KMS ${target} failed (${res.status}: ${kmsErrorType})`);
        if (!isRetryableStatus(res.status) || attempt === this.maxRetries) {
          throw lastError;
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("AWS KMS ")) {
          throw err;
        }
        lastError = new Error(`AWS KMS ${target} request failed: ${(err as Error).name}`);
        if (attempt === this.maxRetries) {
          throw lastError;
        }
      }
    }

    throw lastError ?? new Error(`AWS KMS ${target} failed`);
  }

  async getPublicKey(): Promise<Secp256k1PublicKey> {
    if (this.cachedPublicKey) {
      return { x: [...this.cachedPublicKey.x], y: [...this.cachedPublicKey.y] };
    }

    const res = await this.invokeKms<{ PublicKey?: string; KeySpec?: string }>(
      "TrentService.GetPublicKey",
      { KeyId: this.keyId },
    );

    if (!res.PublicKey || typeof res.PublicKey !== "string") {
      throw new Error("AWS KMS GetPublicKey response missing PublicKey");
    }
    if (res.KeySpec && res.KeySpec !== "ECC_SECG_P256K1") {
      throw new Error(`AWS KMS key spec mismatch: expected ECC_SECG_P256K1, got ${res.KeySpec}`);
    }

    const parsed = parseSpkiSecp256k1PublicKey(res.PublicKey);
    this.cachedPublicKey = parsed;
    return { x: [...parsed.x], y: [...parsed.y] };
  }

  async signDigest(digest: Uint8Array): Promise<Uint8Array> {
    assertValidDigest(digest);

    const res = await this.invokeKms<{ Signature?: string }>("TrentService.Sign", {
      KeyId: this.keyId,
      Message: Buffer.from(digest).toString("base64"),
      MessageType: "DIGEST",
      SigningAlgorithm: "ECDSA_SHA_256",
    });

    if (!res.Signature || typeof res.Signature !== "string") {
      throw new Error("AWS KMS Sign response missing Signature");
    }

    const derBytes = Uint8Array.from(Buffer.from(res.Signature, "base64"));
    return parseDerEcdsaSignature(derBytes);
  }

  async healthCheck(): Promise<boolean> {
    try {
      await this.getPublicKey();
      return true;
    } catch {
      return false;
    }
  }

  toJSON(): Record<string, string> {
    return {
      provider: this.provider,
      keyId: this.keyId,
      region: this.region,
      endpoint: this.endpoint,
    };
  }

  toString(): string {
    return `AwsKmsSigner(region=${this.region}, keyId=${this.keyId})`;
  }
}

// -----------------------------------------------------------------------------
// HashiCorp Vault Transit Signer Plugin (Vault HTTP API, zero external deps)
// -----------------------------------------------------------------------------

export interface HashiCorpVaultTransitSignerOptions {
  address: string;
  token: string;
  keyName: string;
  mountPath?: string;
  keyVersion?: number;
  namespace?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

/**
 * HashiCorp Vault Transit secrets engine signing plugin.
 * Calls `/v1/<mount>/sign/<keyName>` with `prehashed: true` so the issuer
 * private key remains inside Vault's cryptographic barrier and is never
 * exported into application memory.
 */
export class HashiCorpVaultTransitSigner implements IssuerSigningPlugin {
  readonly provider = "vault-transit" as const;
  readonly keyId: string;
  readonly address: string;
  readonly mountPath: string;
  readonly keyVersion?: number;
  readonly namespace?: string;

  #token: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private cachedPublicKey: Secp256k1PublicKey | null = null;

  constructor(options: HashiCorpVaultTransitSignerOptions) {
    if (!options.address?.trim()) {
      throw new Error("HashiCorpVaultTransitSigner requires a Vault address (VAULT_ADDR)");
    }
    if (!options.token?.trim()) {
      throw new Error("HashiCorpVaultTransitSigner requires a Vault token (VAULT_TOKEN)");
    }
    if (!options.keyName?.trim()) {
      throw new Error(
        "HashiCorpVaultTransitSigner requires a Transit key name (VAULT_TRANSIT_KEY_NAME)",
      );
    }

    this.address = options.address.trim().replace(/\/+$/, "");
    this.#token = options.token.trim();
    this.keyId = options.keyName.trim();
    this.mountPath = (options.mountPath?.trim() || "transit").replace(/^\/+|\/+$/g, "");
    this.keyVersion = options.keyVersion;
    this.namespace = options.namespace?.trim() || undefined;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 2;
  }

  clearPublicKeyCache(): void {
    this.cachedPublicKey = null;
  }

  private buildHeaders(includeJsonContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      "X-Vault-Token": this.#token,
      Accept: "application/json",
    };
    if (includeJsonContentType) {
      headers["Content-Type"] = "application/json";
    }
    if (this.namespace) {
      headers["X-Vault-Namespace"] = this.namespace;
    }
    return headers;
  }

  private async requestVault<T>(
    method: "GET" | "POST",
    path: string,
    payload?: Record<string, unknown>,
  ): Promise<T> {
    const url = `${this.address}${path}`;
    const body = payload ? JSON.stringify(payload) : undefined;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await fetchWithTimeout(
          url,
          {
            method,
            headers: this.buildHeaders(Boolean(body)),
            body,
          },
          this.timeoutMs,
        );

        if (res.ok) {
          return (await res.json()) as T;
        }

        lastError = new Error(`Vault Transit ${method} ${path} failed with HTTP ${res.status}`);
        if (!isRetryableStatus(res.status) || attempt === this.maxRetries) {
          throw lastError;
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Vault Transit ")) {
          throw err;
        }
        lastError = new Error(
          `Vault Transit ${method} ${path} request failed: ${(err as Error).name}`,
        );
        if (attempt === this.maxRetries) {
          throw lastError;
        }
      }
    }

    throw lastError ?? new Error(`Vault Transit ${method} ${path} failed`);
  }

  async getPublicKey(): Promise<Secp256k1PublicKey> {
    if (this.cachedPublicKey) {
      return { x: [...this.cachedPublicKey.x], y: [...this.cachedPublicKey.y] };
    }

    const encodedKey = encodeURIComponent(this.keyId);
    const res = await this.requestVault<{
      data?: {
        latest_version?: number;
        keys?: Record<string, { public_key?: string }>;
      };
    }>("GET", `/v1/${this.mountPath}/keys/${encodedKey}`);

    const version = String(this.keyVersion ?? res.data?.latest_version ?? 1);
    const keyEntry = res.data?.keys?.[version];
    if (!keyEntry?.public_key) {
      throw new Error(
        `Vault Transit key "${this.keyId}" version ${version} is missing public_key metadata`,
      );
    }

    const parsed = parseSpkiSecp256k1PublicKey(keyEntry.public_key);
    this.cachedPublicKey = parsed;
    return { x: [...parsed.x], y: [...parsed.y] };
  }

  async signDigest(digest: Uint8Array): Promise<Uint8Array> {
    assertValidDigest(digest);

    const encodedKey = encodeURIComponent(this.keyId);
    const payload: Record<string, unknown> = {
      input: Buffer.from(digest).toString("base64"),
      prehashed: true,
      hash_algorithm: "sha2-256",
      marshaling_algorithm: "asn1",
    };
    if (this.keyVersion !== undefined) {
      payload.key_version = this.keyVersion;
    }

    const res = await this.requestVault<{ data?: { signature?: string } }>(
      "POST",
      `/v1/${this.mountPath}/sign/${encodedKey}`,
      payload,
    );

    const vaultSig = res.data?.signature;
    if (!vaultSig || typeof vaultSig !== "string") {
      throw new Error("Vault Transit sign response missing signature");
    }

    const match = /^vault:v\d+:([A-Za-z0-9+/=_-]+)$/.exec(vaultSig.trim());
    if (!match) {
      throw new Error("Malformed Vault Transit signature format (expected vault:v<N>:<base64>)");
    }

    const sigBytes = Uint8Array.from(Buffer.from(match[1], "base64"));
    if (sigBytes.length === 64) {
      return normalizeCompactSignature(sigBytes);
    }
    return parseDerEcdsaSignature(sigBytes);
  }

  async healthCheck(): Promise<boolean> {
    try {
      const res = await fetchWithTimeout(
        `${this.address}/v1/sys/health`,
        { method: "GET", headers: { Accept: "application/json" } },
        this.timeoutMs,
      );
      return res.status === 200 || res.status === 429;
    } catch {
      return false;
    }
  }

  toJSON(): Record<string, string | number | undefined> {
    return {
      provider: this.provider,
      keyId: this.keyId,
      address: this.address,
      mountPath: this.mountPath,
      keyVersion: this.keyVersion,
    };
  }

  toString(): string {
    return `HashiCorpVaultTransitSigner(mount=${this.mountPath}, keyId=${this.keyId})`;
  }
}

// -----------------------------------------------------------------------------
// Local Dev Fallback Signer Plugin
// -----------------------------------------------------------------------------

export class LocalEnvSigner implements IssuerSigningPlugin {
  readonly provider = "local" as const;
  readonly keyId = "local-env-secp256k1";
  #privateKey: Uint8Array;

  constructor(privateKeyHex: string) {
    if (!/^[0-9a-fA-F]{64}$/.test(privateKeyHex)) {
      throw new Error("LocalEnvSigner requires a 64-character hex secp256k1 private key");
    }
    this.#privateKey = Uint8Array.from(Buffer.from(privateKeyHex, "hex"));
  }

  async getPublicKey(): Promise<Secp256k1PublicKey> {
    const pub = secp256k1.getPublicKey(this.#privateKey, false);
    return {
      x: Array.from(pub.slice(1, 33)),
      y: Array.from(pub.slice(33, 65)),
    };
  }

  async signDigest(digest: Uint8Array): Promise<Uint8Array> {
    assertValidDigest(digest);
    const sig = secp256k1.sign(digest, this.#privateKey, { prehash: false });
    return normalizeCompactSignature(Uint8Array.from(sig));
  }

  async healthCheck(): Promise<boolean> {
    return true;
  }

  toJSON(): Record<string, string> {
    return { provider: this.provider, keyId: this.keyId };
  }

  toString(): string {
    return "LocalEnvSigner(redacted)";
  }
}

// -----------------------------------------------------------------------------
// Factory: select signing plugin from explicit config or server environment
// -----------------------------------------------------------------------------

export type IssuerSignerPluginConfig =
  | ({ provider: "aws-kms" } & Partial<AwsKmsSignerOptions>)
  | ({ provider: "vault-transit" } & Partial<HashiCorpVaultTransitSignerOptions>)
  | { provider: "local"; privateKeyHex?: string };

/**
 * Resolves the configured signing plugin provider from `ISSUER_SIGNER_PROVIDER`
 * (or auto-detects from `AWS_KMS_KEY_ID` / `VAULT_TRANSIT_KEY_NAME` when unset).
 */
export function resolveConfiguredSignerProvider(): IssuerSignerProvider {
  const explicit = process.env.ISSUER_SIGNER_PROVIDER?.trim().toLowerCase();
  if (explicit === "aws-kms" || explicit === "vault-transit" || explicit === "local") {
    return explicit;
  }
  if (explicit) {
    throw new Error(
      `Unsupported ISSUER_SIGNER_PROVIDER "${explicit}". Expected "aws-kms", "vault-transit", or "local".`,
    );
  }
  if (process.env.AWS_KMS_KEY_ID?.trim()) return "aws-kms";
  if (process.env.VAULT_TRANSIT_KEY_NAME?.trim()) return "vault-transit";
  return "local";
}

/**
 * Instantiates a pluggable `IssuerSigningPlugin` from explicit configuration
 * or server-side environment variables.
 */
export function createIssuerSigningPlugin(config?: IssuerSignerPluginConfig): IssuerSigningPlugin {
  const provider = config?.provider ?? resolveConfiguredSignerProvider();

  if (provider === "aws-kms") {
    const opts: Partial<AwsKmsSignerOptions> = config?.provider === "aws-kms" ? config : {};
    const signer = new AwsKmsSigner({
      keyId: opts.keyId ?? process.env.AWS_KMS_KEY_ID ?? "",
      region: opts.region ?? process.env.AWS_KMS_REGION ?? process.env.AWS_REGION ?? "",
      accessKeyId: opts.accessKeyId ?? process.env.AWS_ACCESS_KEY_ID ?? "",
      secretAccessKey: opts.secretAccessKey ?? process.env.AWS_SECRET_ACCESS_KEY ?? "",
      sessionToken: opts.sessionToken ?? process.env.AWS_SESSION_TOKEN,
      endpoint: opts.endpoint ?? process.env.AWS_KMS_ENDPOINT,
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries,
    });
    logger.info(
      stripSensitiveFields({
        event: "issuer_signer_plugin_initialized",
        provider: signer.provider,
        region: signer.region,
      }),
      "Initialized AWS KMS issuer signing plugin.",
    );
    return signer;
  }

  if (provider === "vault-transit") {
    const opts: Partial<HashiCorpVaultTransitSignerOptions> =
      config?.provider === "vault-transit" ? config : {};
    const envVersion = process.env.VAULT_TRANSIT_KEY_VERSION?.trim();
    let parsedVersion: number | undefined;
    if (envVersion) {
      if (!/^\d+$/.test(envVersion)) {
        throw new Error("VAULT_TRANSIT_KEY_VERSION must be a positive integer");
      }
      parsedVersion = Number.parseInt(envVersion, 10);
      if (parsedVersion < 1) {
        throw new Error("VAULT_TRANSIT_KEY_VERSION must be a positive integer");
      }
    }
    const signer = new HashiCorpVaultTransitSigner({
      address: opts.address ?? process.env.VAULT_ADDR ?? "",
      token: opts.token ?? process.env.VAULT_TOKEN ?? "",
      keyName: opts.keyName ?? process.env.VAULT_TRANSIT_KEY_NAME ?? "",
      mountPath: opts.mountPath ?? process.env.VAULT_TRANSIT_MOUNT_PATH ?? "transit",
      keyVersion: opts.keyVersion ?? parsedVersion,
      namespace: opts.namespace ?? process.env.VAULT_NAMESPACE,
      timeoutMs: opts.timeoutMs,
      maxRetries: opts.maxRetries,
    });
    logger.info(
      stripSensitiveFields({
        event: "issuer_signer_plugin_initialized",
        provider: signer.provider,
        mountPath: signer.mountPath,
      }),
      "Initialized HashiCorp Vault Transit issuer signing plugin.",
    );
    return signer;
  }

  const keyHex =
    (config?.provider === "local" ? config.privateKeyHex : undefined) ??
    process.env.ISSUER_PRIVATE_KEY ??
    "";
  return new LocalEnvSigner(keyHex);
}

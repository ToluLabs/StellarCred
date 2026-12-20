"use client";

/**
 * qr-ephemeral-transfer.ts — Ephemeral ECDH key exchange protocol for
 * peer-to-peer credential transfer over dynamic QR codes (#1092).
 *
 * Security properties:
 * 1. Zero plaintext credential data in QR codes — shoulder-surfers or cameras
 *    observing both QR codes cannot decrypt the payload without an ephemeral
 *    private key that never leaves its device.
 * 2. Forward secrecy — fresh, non-extractable NIST P-256 ephemeral keypairs
 *    are generated per transfer session via WebCrypto (`crypto.subtle`).
 * 3. Transcript-bound session key — ECDH shared secret is fed into
 *    HKDF-SHA-256 with `salt = sessionId` and `info = domain || senderPub || receiverPub`.
 * 4. Authenticated encryption with AAD — AES-256-GCM binds ciphertext to the
 *    protocol version, session ID, and both ephemeral public keys.
 * 5. MITM detection via SAS — both peers independently derive a 6-digit Short
 *    Authentication String (SAS) from the session transcript for visual check.
 * 6. Replay & expiry protection — sessions are single-use and expire after a
 *    short TTL (default 2 minutes).
 */

import { parseCredential, type Credential } from "./credential";
import { decodeB64, encodeB64Url, IV_BYTES } from "./credential-crypto";
import { filterCredentialForExport } from "./export-visibility";
import { zeroizeBytes } from "./constant-time-ec";

export const QR_ECDH_PROTOCOL_SCHEME = "stellarcred:";
export const QR_ECDH_PROTOCOL_HOST = "qr-ecdh";
export const QR_ECDH_VERSION = "v1";
export const DEFAULT_QR_SESSION_TTL_MS = 2 * 60 * 1000; // 2 minutes
export const MAX_QR_SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes

const SESSION_ID_BYTES = 16;
const UNCOMPRESSED_P256_PUBKEY_BYTES = 65;
const HKDF_KEY_INFO_PREFIX = new TextEncoder().encode("stellarcred-qr-ecdh-v1-key:");
const HKDF_SAS_INFO_PREFIX = new TextEncoder().encode("stellarcred-qr-ecdh-v1-sas:");

export type QrTransferErrorCode =
  | "INVALID_URI"
  | "INVALID_PUBLIC_KEY"
  | "EXPIRED_SESSION"
  | "SESSION_CONSUMED"
  | "SESSION_MISMATCH"
  | "DECRYPTION_FAILED";

export class QrTransferProtocolError extends Error {
  readonly code: QrTransferErrorCode;

  constructor(code: QrTransferErrorCode, message: string) {
    super(message);
    this.name = "QrTransferProtocolError";
    this.code = code;
  }
}

export interface QrOfferPayload {
  readonly version: typeof QR_ECDH_VERSION;
  readonly sessionId: string;
  readonly receiverPublicKeyRaw: Uint8Array;
  readonly expiresAt: number;
}

export interface QrEncryptedPayload {
  readonly version: typeof QR_ECDH_VERSION;
  readonly sessionId: string;
  readonly senderPublicKeyRaw: Uint8Array;
  readonly iv: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export interface QrReceiverSession {
  readonly sessionId: string;
  readonly offerUri: string;
  readonly receiverPublicKeyRaw: Uint8Array;
  readonly expiresAt: number;
  readonly privateKey: CryptoKey;
  consumed: boolean;
}

export interface QrSenderResult {
  readonly sessionId: string;
  readonly payloadUri: string;
  readonly sasCode: string;
  readonly expiresAt: number;
}

export interface QrReceiveResult {
  readonly credential: Credential;
  readonly sasCode: string;
  readonly sessionId: string;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.length;
  }
  return out;
}

function assertValidUncompressedP256Key(raw: Uint8Array): void {
  if (raw.length !== UNCOMPRESSED_P256_PUBKEY_BYTES || raw[0] !== 0x04) {
    throw new QrTransferProtocolError(
      "INVALID_PUBLIC_KEY",
      "Expected a 65-byte uncompressed NIST P-256 public key (0x04 || x || y).",
    );
  }
}

async function generateEphemeralP256Keypair(): Promise<{
  privateKey: CryptoKey;
  publicKeyRaw: Uint8Array;
}> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false, // non-extractable private key
    ["deriveBits"],
  );
  const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey));
  assertValidUncompressedP256Key(publicKeyRaw);
  return { privateKey: keyPair.privateKey, publicKeyRaw };
}

async function importPeerP256PublicKey(raw: Uint8Array): Promise<CryptoKey> {
  assertValidUncompressedP256Key(raw);
  try {
    return await crypto.subtle.importKey(
      "raw",
      raw as BufferSource,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
  } catch (err) {
    throw new QrTransferProtocolError(
      "INVALID_PUBLIC_KEY",
      `Peer P-256 public key is invalid or not on curve: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function buildTranscriptAad(
  sessionIdBytes: Uint8Array,
  senderPub: Uint8Array,
  receiverPub: Uint8Array,
): Uint8Array {
  return concatBytes(
    new TextEncoder().encode(`${QR_ECDH_PROTOCOL_HOST}/${QR_ECDH_VERSION}:`),
    sessionIdBytes,
    senderPub,
    receiverPub,
  );
}

/**
 * Derives the session-bound AES-256-GCM key and 6-digit SAS verification code
 * from ECDH(localPrivateKey, peerPublicKey) + HKDF-SHA-256.
 */
async function deriveSessionMaterial(params: {
  localPrivateKey: CryptoKey;
  peerPublicKeyRaw: Uint8Array;
  senderPublicKeyRaw: Uint8Array;
  receiverPublicKeyRaw: Uint8Array;
  sessionIdBytes: Uint8Array;
}): Promise<{ aesKey: CryptoKey; sasCode: string }> {
  const peerKey = await importPeerP256PublicKey(params.peerPublicKeyRaw);
  const sharedBits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: peerKey },
      params.localPrivateKey,
      256,
    ),
  );

  let hkdfBaseKey: CryptoKey;
  try {
    hkdfBaseKey = await crypto.subtle.importKey(
      "raw",
      sharedBits as BufferSource,
      "HKDF",
      false,
      ["deriveKey", "deriveBits"],
    );
  } finally {
    zeroizeBytes(sharedBits);
  }

  const transcript = concatBytes(params.senderPublicKeyRaw, params.receiverPublicKeyRaw);
  const keyInfo = concatBytes(HKDF_KEY_INFO_PREFIX, transcript);
  const sasInfo = concatBytes(HKDF_SAS_INFO_PREFIX, transcript);

  const aesKey = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: params.sessionIdBytes as BufferSource,
      info: keyInfo as BufferSource,
    },
    hkdfBaseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );

  const sasBits = new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: params.sessionIdBytes as BufferSource,
        info: sasInfo as BufferSource,
      },
      hkdfBaseKey,
      32,
    ),
  );

  const sasNum =
    ((sasBits[0] << 24) | (sasBits[1] << 16) | (sasBits[2] << 8) | sasBits[3]) >>> 0;
  const sasCode = String(sasNum % 1_000_000).padStart(6, "0");
  zeroizeBytes(sasBits);

  return { aesKey, sasCode };
}

/**
 * Step 1 (Receiver): Create a single-use ephemeral ECDH receiver session and
 * encode the Offer QR URI to display on the receiving device.
 */
export async function createReceiverSession(options?: {
  ttlMs?: number;
  now?: number;
}): Promise<QrReceiverSession> {
  const now = options?.now ?? Date.now();
  const ttlMs = Math.min(
    Math.max(options?.ttlMs ?? DEFAULT_QR_SESSION_TTL_MS, 5_000),
    MAX_QR_SESSION_TTL_MS,
  );
  const expiresAt = now + ttlMs;

  const sessionIdBytes = crypto.getRandomValues(new Uint8Array(SESSION_ID_BYTES));
  const sessionId = encodeB64Url(sessionIdBytes);
  const { privateKey, publicKeyRaw } = await generateEphemeralP256Keypair();

  const offerUri = encodeReceiverOfferQr({
    version: QR_ECDH_VERSION,
    sessionId,
    receiverPublicKeyRaw: publicKeyRaw,
    expiresAt,
  });

  return {
    sessionId,
    offerUri,
    receiverPublicKeyRaw: publicKeyRaw,
    expiresAt,
    privateKey,
    consumed: false,
  };
}

export function encodeReceiverOfferQr(offer: QrOfferPayload): string {
  assertValidUncompressedP256Key(offer.receiverPublicKeyRaw);
  const params = new URLSearchParams({
    s: offer.sessionId,
    pk: encodeB64Url(offer.receiverPublicKeyRaw),
    exp: String(offer.expiresAt),
  });
  return `${QR_ECDH_PROTOCOL_SCHEME}//${QR_ECDH_PROTOCOL_HOST}/${offer.version}/offer?${params.toString()}`;
}

export function parseReceiverOfferQr(uri: string, now: number = Date.now()): QrOfferPayload {
  let parsed: URL;
  try {
    parsed = new URL(uri.trim());
  } catch {
    throw new QrTransferProtocolError("INVALID_URI", "Malformed ephemeral QR offer URI.");
  }

  if (
    parsed.protocol !== QR_ECDH_PROTOCOL_SCHEME ||
    parsed.hostname !== QR_ECDH_PROTOCOL_HOST ||
    parsed.pathname !== `/${QR_ECDH_VERSION}/offer`
  ) {
    throw new QrTransferProtocolError("INVALID_URI", "Unsupported QR ephemeral offer URI format.");
  }

  const sessionId = parsed.searchParams.get("s");
  const pkB64 = parsed.searchParams.get("pk");
  const expStr = parsed.searchParams.get("exp");

  if (!sessionId || !pkB64 || !expStr) {
    throw new QrTransferProtocolError("INVALID_URI", "Missing required parameters in QR offer URI.");
  }

  const expiresAt = Number(expStr);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new QrTransferProtocolError("INVALID_URI", "Invalid expiration timestamp in QR offer.");
  }
  if (now > expiresAt) {
    throw new QrTransferProtocolError(
      "EXPIRED_SESSION",
      "The receiver QR offer has expired. Generate a fresh QR code on the receiving device.",
    );
  }

  let receiverPublicKeyRaw: Uint8Array;
  try {
    receiverPublicKeyRaw = decodeB64(pkB64);
  } catch {
    throw new QrTransferProtocolError("INVALID_PUBLIC_KEY", "Malformed base64url public key.");
  }
  assertValidUncompressedP256Key(receiverPublicKeyRaw);

  return {
    version: QR_ECDH_VERSION,
    sessionId,
    receiverPublicKeyRaw,
    expiresAt,
  };
}

export function encodeSenderPayloadQr(payload: QrEncryptedPayload): string {
  assertValidUncompressedP256Key(payload.senderPublicKeyRaw);
  const params = new URLSearchParams({
    s: payload.sessionId,
    pk: encodeB64Url(payload.senderPublicKeyRaw),
    iv: encodeB64Url(payload.iv),
    ct: encodeB64Url(payload.ciphertext),
  });
  return `${QR_ECDH_PROTOCOL_SCHEME}//${QR_ECDH_PROTOCOL_HOST}/${payload.version}/payload?${params.toString()}`;
}

export function parseSenderPayloadQr(uri: string): QrEncryptedPayload {
  let parsed: URL;
  try {
    parsed = new URL(uri.trim());
  } catch {
    throw new QrTransferProtocolError("INVALID_URI", "Malformed ephemeral QR payload URI.");
  }

  if (
    parsed.protocol !== QR_ECDH_PROTOCOL_SCHEME ||
    parsed.hostname !== QR_ECDH_PROTOCOL_HOST ||
    parsed.pathname !== `/${QR_ECDH_VERSION}/payload`
  ) {
    throw new QrTransferProtocolError(
      "INVALID_URI",
      "Unsupported QR ephemeral payload URI format.",
    );
  }

  const sessionId = parsed.searchParams.get("s");
  const pkB64 = parsed.searchParams.get("pk");
  const ivB64 = parsed.searchParams.get("iv");
  const ctB64 = parsed.searchParams.get("ct");

  if (!sessionId || !pkB64 || !ivB64 || !ctB64) {
    throw new QrTransferProtocolError(
      "INVALID_URI",
      "Missing required parameters in QR payload URI.",
    );
  }

  let senderPublicKeyRaw: Uint8Array;
  let iv: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    senderPublicKeyRaw = decodeB64(pkB64);
    iv = decodeB64(ivB64);
    ciphertext = decodeB64(ctB64);
  } catch {
    throw new QrTransferProtocolError("INVALID_URI", "Malformed base64url fields in QR payload.");
  }

  assertValidUncompressedP256Key(senderPublicKeyRaw);
  if (iv.length !== IV_BYTES) {
    throw new QrTransferProtocolError("INVALID_URI", "Invalid AES-GCM IV length in QR payload.");
  }
  if (ciphertext.length < 16) {
    throw new QrTransferProtocolError("INVALID_URI", "Truncated ciphertext in QR payload.");
  }

  return {
    version: QR_ECDH_VERSION,
    sessionId,
    senderPublicKeyRaw,
    iv,
    ciphertext,
  };
}

/**
 * Step 2 (Sender): Scan/read the receiver's Offer QR, generate an ephemeral
 * sender P-256 keypair, derive the session key, and encrypt the credential
 * payload into a Payload QR URI + 6-digit SAS code.
 */
export async function createSenderEncryptedPayload(
  offerUri: string,
  credential: Credential,
  now: number = Date.now(),
): Promise<QrSenderResult> {
  const offer = parseReceiverOfferQr(offerUri, now);
  const sessionIdBytes = decodeB64(offer.sessionId);
  const { privateKey: senderPriv, publicKeyRaw: senderPub } = await generateEphemeralP256Keypair();

  const { aesKey, sasCode } = await deriveSessionMaterial({
    localPrivateKey: senderPriv,
    peerPublicKeyRaw: offer.receiverPublicKeyRaw,
    senderPublicKeyRaw: senderPub,
    receiverPublicKeyRaw: offer.receiverPublicKeyRaw,
    sessionIdBytes,
  });

  const exportable = filterCredentialForExport(credential);
  const plaintext = new TextEncoder().encode(JSON.stringify(exportable));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const aad = buildTranscriptAad(sessionIdBytes, senderPub, offer.receiverPublicKeyRaw);

  let ciphertext: Uint8Array;
  try {
    ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: iv as BufferSource,
          additionalData: aad as BufferSource,
        },
        aesKey,
        plaintext as BufferSource,
      ),
    );
  } finally {
    zeroizeBytes(plaintext);
  }

  const payloadUri = encodeSenderPayloadQr({
    version: QR_ECDH_VERSION,
    sessionId: offer.sessionId,
    senderPublicKeyRaw: senderPub,
    iv,
    ciphertext,
  });

  return {
    sessionId: offer.sessionId,
    payloadUri,
    sasCode,
    expiresAt: offer.expiresAt,
  };
}

/**
 * Step 3 (Receiver): Decrypt the sender's Payload QR using the receiver's
 * ephemeral private key, verify session binding and single-use semantics, and
 * return the validated Credential + 6-digit SAS code.
 */
export async function receiveEncryptedCredential(
  session: QrReceiverSession,
  payloadUri: string,
  now: number = Date.now(),
): Promise<QrReceiveResult> {
  if (session.consumed) {
    throw new QrTransferProtocolError(
      "SESSION_CONSUMED",
      "This ephemeral transfer session has already been used.",
    );
  }
  if (now > session.expiresAt) {
    session.consumed = true;
    throw new QrTransferProtocolError(
      "EXPIRED_SESSION",
      "This ephemeral transfer session has expired.",
    );
  }

  const payload = parseSenderPayloadQr(payloadUri);
  if (payload.sessionId !== session.sessionId) {
    throw new QrTransferProtocolError(
      "SESSION_MISMATCH",
      "QR payload belongs to a different transfer session.",
    );
  }

  const sessionIdBytes = decodeB64(session.sessionId);
  const { aesKey, sasCode } = await deriveSessionMaterial({
    localPrivateKey: session.privateKey,
    peerPublicKeyRaw: payload.senderPublicKeyRaw,
    senderPublicKeyRaw: payload.senderPublicKeyRaw,
    receiverPublicKeyRaw: session.receiverPublicKeyRaw,
    sessionIdBytes,
  });

  const aad = buildTranscriptAad(
    sessionIdBytes,
    payload.senderPublicKeyRaw,
    session.receiverPublicKeyRaw,
  );

  let plaintextBytes: Uint8Array;
  try {
    plaintextBytes = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: payload.iv as BufferSource,
          additionalData: aad as BufferSource,
        },
        aesKey,
        payload.ciphertext as BufferSource,
      ),
    );
  } catch {
    throw new QrTransferProtocolError(
      "DECRYPTION_FAILED",
      "Failed to decrypt credential payload (tampered QR or wrong session key).",
    );
  }

  try {
    const json = new TextDecoder().decode(plaintextBytes);
    const credential = parseCredential(json);
    session.consumed = true;
    return {
      credential,
      sasCode,
      sessionId: session.sessionId,
    };
  } finally {
    zeroizeBytes(plaintextBytes);
  }
}

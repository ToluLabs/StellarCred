import { describe, it, expect } from "vitest";
import {
  createReceiverSession,
  createSenderEncryptedPayload,
  parseReceiverOfferQr,
  parseSenderPayloadQr,
  QrTransferProtocolError,
  receiveEncryptedCredential,
} from "../qr-ephemeral-transfer";
import type { Credential } from "../credential";

const SAMPLE_CREDENTIAL: Credential = {
  type: "kyc",
  title: "KYC Verified Identity",
  claim: "Verified KYC Tier 2",
  issuer: "StellarCred Authority",
  issuerId: "issuer-01",
  holder: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  value: "0x1234567890abcdef",
  salt: "0xdeadbeefcafebabe",
  commitment: "0x99887766554433221100",
  sig: Array.from({ length: 64 }, (_, i) => i),
  issuerPubX: Array.from({ length: 32 }, (_, i) => i + 1),
  issuerPubY: Array.from({ length: 32 }, (_, i) => i + 33),
  issuedAt: 1_700_000_000,
  expiry: "2099-01-01",
};

describe("qr-ephemeral-transfer (#1092)", () => {
  it("completes a full ECDH P-256 ephemeral QR handshake with matching 6-digit SAS code", async () => {
    const now = 1_700_000_000_000;
    const receiverSession = await createReceiverSession({ ttlMs: 120_000, now });

    // Offer QR URI parses cleanly and carries no credential plaintext
    const parsedOffer = parseReceiverOfferQr(receiverSession.offerUri, now + 1_000);
    expect(parsedOffer.sessionId).toBe(receiverSession.sessionId);
    expect(parsedOffer.receiverPublicKeyRaw.length).toBe(65);
    expect(parsedOffer.receiverPublicKeyRaw[0]).toBe(0x04);

    // Sender encrypts credential for receiver
    const senderRes = await createSenderEncryptedPayload(
      receiverSession.offerUri,
      SAMPLE_CREDENTIAL,
      now + 2_000,
    );
    expect(senderRes.sasCode).toMatch(/^\d{6}$/);
    expect(senderRes.payloadUri).toContain("stellarcred://qr-ecdh/v1/payload?");

    // Shoulder-surfing check: no plaintext credential fields appear anywhere in the QR URI
    expect(senderRes.payloadUri).not.toContain(SAMPLE_CREDENTIAL.commitment);
    expect(senderRes.payloadUri).not.toContain(SAMPLE_CREDENTIAL.salt);
    expect(senderRes.payloadUri).not.toContain(SAMPLE_CREDENTIAL.value);
    expect(senderRes.payloadUri).not.toContain(SAMPLE_CREDENTIAL.holder);

    // Receiver decrypts payload and verifies SAS matches sender
    const received = await receiveEncryptedCredential(
      receiverSession,
      senderRes.payloadUri,
      now + 3_000,
    );

    expect(received.sasCode).toBe(senderRes.sasCode);
    expect(received.credential.commitment).toBe(SAMPLE_CREDENTIAL.commitment);
    expect(received.credential.salt).toBe(SAMPLE_CREDENTIAL.salt);
    expect(received.credential.value).toBe(SAMPLE_CREDENTIAL.value);
    expect(received.credential.type).toBe("kyc");
    expect(receiverSession.consumed).toBe(true);
  });

  it("enforces forward secrecy: two sessions for the same credential produce distinct ciphertexts and keys", async () => {
    const now = 1_700_000_000_000;
    const s1 = await createReceiverSession({ now });
    const s2 = await createReceiverSession({ now });

    const p1 = await createSenderEncryptedPayload(s1.offerUri, SAMPLE_CREDENTIAL, now);
    const p2 = await createSenderEncryptedPayload(s2.offerUri, SAMPLE_CREDENTIAL, now);

    expect(p1.sessionId).not.toBe(p2.sessionId);
    expect(p1.payloadUri).not.toBe(p2.payloadUri);

    const parsed1 = parseSenderPayloadQr(p1.payloadUri);
    const parsed2 = parseSenderPayloadQr(p2.payloadUri);
    expect(parsed1.ciphertext).not.toEqual(parsed2.ciphertext);
  });

  it("rejects single-use replay attempts on an already consumed receiver session", async () => {
    const now = 1_700_000_000_000;
    const session = await createReceiverSession({ now });
    const senderRes = await createSenderEncryptedPayload(session.offerUri, SAMPLE_CREDENTIAL, now);

    await receiveEncryptedCredential(session, senderRes.payloadUri, now + 1000);

    await expect(
      receiveEncryptedCredential(session, senderRes.payloadUri, now + 2000),
    ).rejects.toMatchObject({
      name: "QrTransferProtocolError",
      code: "SESSION_CONSUMED",
    });
  });

  it("rejects expired offer URIs and expired receiver sessions", async () => {
    const now = 1_700_000_000_000;
    const session = await createReceiverSession({ ttlMs: 10_000, now });

    await expect(
      createSenderEncryptedPayload(session.offerUri, SAMPLE_CREDENTIAL, now + 20_000),
    ).rejects.toMatchObject({
      name: "QrTransferProtocolError",
      code: "EXPIRED_SESSION",
    });

    const validSender = await createSenderEncryptedPayload(
      session.offerUri,
      SAMPLE_CREDENTIAL,
      now + 1_000,
    );
    await expect(
      receiveEncryptedCredential(session, validSender.payloadUri, now + 20_000),
    ).rejects.toMatchObject({
      name: "QrTransferProtocolError",
      code: "EXPIRED_SESSION",
    });
  });

  it("rejects payloads bound to a different session (MITM / cross-session swap)", async () => {
    const now = 1_700_000_000_000;
    const sessionA = await createReceiverSession({ now });
    const sessionB = await createReceiverSession({ now });

    const senderForB = await createSenderEncryptedPayload(
      sessionB.offerUri,
      SAMPLE_CREDENTIAL,
      now,
    );

    await expect(
      receiveEncryptedCredential(sessionA, senderForB.payloadUri, now),
    ).rejects.toMatchObject({
      name: "QrTransferProtocolError",
      code: "SESSION_MISMATCH",
    });
  });

  it("rejects tampered ciphertext (AES-GCM authentication failure)", async () => {
    const now = 1_700_000_000_000;
    const session = await createReceiverSession({ now });
    const senderRes = await createSenderEncryptedPayload(session.offerUri, SAMPLE_CREDENTIAL, now);

    const url = new URL(senderRes.payloadUri);
    const ct = url.searchParams.get("ct")!;
    // Flip a character in the base64url ciphertext
    const flipped = (ct[0] === "A" ? "B" : "A") + ct.slice(1);
    url.searchParams.set("ct", flipped);

    await expect(
      receiveEncryptedCredential(session, url.toString(), now),
    ).rejects.toMatchObject({
      name: "QrTransferProtocolError",
      code: "DECRYPTION_FAILED",
    });
  });

  it("rejects malformed URIs and invalid public keys", async () => {
    expect(() => parseReceiverOfferQr("https://evil.example/offer")).toThrowError(
      QrTransferProtocolError,
    );
    expect(() =>
      parseReceiverOfferQr("stellarcred://qr-ecdh/v1/offer?s=abc&pk=AAAA&exp=9999999999999"),
    ).toThrowError(QrTransferProtocolError);
    expect(() => parseSenderPayloadQr("stellarcred://qr-ecdh/v1/payload?s=abc")).toThrowError(
      QrTransferProtocolError,
    );
  });
});

import { describe, it, expect } from "vitest";
import {
  buildSchemaReference,
  canonicalizeJson,
  createSignedVerificationReceipt,
  generateReceiptSigningKeyPair,
  normalizePublicInputs,
  normalizeTimestamp,
  serializeVerificationReceiptJsonLd,
  verifyVerificationReceipt,
} from "./verification-receipt";
import {
  buildReceiptFilename,
  escapePdfLiteral,
  renderVerificationReceiptPdf,
} from "./verification-receipt-pdf";

const SAMPLE_TX_HASH = "a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00";
const SAMPLE_HOLDER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const SAMPLE_ISSUER = "GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ";

function make64BytePublicInputs(): Uint8Array {
  const buf = new Uint8Array(64);
  buf[31] = 18; // field element 0: threshold 18
  buf[63] = 1; // field element 1: verified boolean 1
  return buf;
}

describe("verification-receipt (JSON-LD + WebCrypto signatures)", () => {
  it("creates and verifies an Ed25519-signed JSON-LD verification receipt", async () => {
    const kp = await generateReceiptSigningKeyPair("Ed25519");
    const receipt = await createSignedVerificationReceipt(
      {
        transactionHash: SAMPLE_TX_HASH,
        timestamp: 1766580000,
        publicInputs: make64BytePublicInputs(),
        credentialType: "age",
        claim: "age ≥ 18",
        holder: SAMPLE_HOLDER,
        issuerId: SAMPLE_ISSUER,
        circuitVersion: "1.0.0",
        circuitVkVersion: 1,
        network: "testnet",
        proofRegistryContract: "CCPROOFREGISTRYTEST1234567890",
      },
      kp,
    );

    expect(receipt["@context"]).toContain("https://www.w3.org/2018/credentials/v1");
    expect(receipt.transactionHash).toBe(SAMPLE_TX_HASH);
    expect(receipt.timestamp).toBe("2025-12-24T12:40:00.000Z");
    expect(receipt.schemaReference).toBe(
      "https://stellarcred.xyz/schemas/credentials/age/v1.0.0#vk-1",
    );
    expect(receipt.publicInputs).toHaveLength(2);
    expect(receipt.publicInputs[0]).toBe("0x" + "00".repeat(31) + "12");
    expect(receipt.publicInputs[1]).toBe("0x" + "00".repeat(31) + "01");
    expect("d" in receipt.proof.publicKeyJwk).toBe(false);

    const parsed = JSON.parse(serializeVerificationReceiptJsonLd(receipt));
    const outcome = await verifyVerificationReceipt(parsed);
    expect(outcome.valid).toBe(true);
    expect(outcome.payloadSha256).toHaveLength(64);
    expect(outcome.keyFingerprint).toHaveLength(16);
  });

  it("supports ECDSA-P256-SHA256 receipt signatures and verifies cleanly", async () => {
    const kp = await generateReceiptSigningKeyPair("ECDSA-P256-SHA256");
    expect(kp.algorithm).toBe("ECDSA-P256-SHA256");
    const receipt = await createSignedVerificationReceipt(
      {
        transactionHash: SAMPLE_TX_HASH,
        timestamp: "2026-12-24T00:00:00.000Z",
        publicInputs: ["0x01", "0x02"],
        credentialType: "kyc",
        holder: SAMPLE_HOLDER,
      },
      kp,
    );
    const verified = await verifyVerificationReceipt(receipt);
    expect(verified.valid).toBe(true);
  });

  it("rejects any tampering of transactionHash, timestamp, publicInputs, schemaReference, or proof", async () => {
    const kp = await generateReceiptSigningKeyPair("Ed25519");
    const otherKp = await generateReceiptSigningKeyPair("Ed25519");
    const base = await createSignedVerificationReceipt(
      {
        transactionHash: SAMPLE_TX_HASH,
        timestamp: "2026-12-24T10:15:30.000Z",
        publicInputs: make64BytePublicInputs(),
        credentialType: "income",
        claim: "income > $200,000",
        holder: SAMPLE_HOLDER,
      },
      kp,
    );

    const badTx = structuredClone(base);
    badTx.transactionHash = "ff" + SAMPLE_TX_HASH.slice(2);
    badTx.verificationEvidence.transactionHash = badTx.transactionHash;
    expect((await verifyVerificationReceipt(badTx)).valid).toBe(false);

    const badInputs = structuredClone(base);
    badInputs.publicInputs = ["0x99"];
    badInputs.verificationEvidence.publicInputs = ["0x99"];
    expect((await verifyVerificationReceipt(badInputs)).valid).toBe(false);

    const badTime = structuredClone(base);
    badTime.timestamp = "2026-12-25T10:15:30.000Z";
    badTime.verificationEvidence.timestamp = badTime.timestamp;
    expect((await verifyVerificationReceipt(badTime)).valid).toBe(false);

    const badSchema = structuredClone(base);
    badSchema.schemaReference = "https://evil.example/schema";
    badSchema.verificationEvidence.schemaReference = badSchema.schemaReference;
    badSchema.credentialSchema.id = badSchema.schemaReference;
    expect((await verifyVerificationReceipt(badSchema)).valid).toBe(false);

    const badKey = structuredClone(base);
    badKey.proof.publicKeyJwk = otherKp.publicKeyJwk;
    badKey.proof.verificationMethod = otherKp.verificationMethod;
    expect((await verifyVerificationReceipt(badKey)).valid).toBe(false);

    const leakedPrivateKey = structuredClone(base);
    leakedPrivateKey.proof.publicKeyJwk = { ...base.proof.publicKeyJwk, d: "secret" };
    expect((await verifyVerificationReceipt(leakedPrivateKey)).valid).toBe(false);
  });

  it("normalizes canonical JSON, timestamps, schema references, and hex public inputs", () => {
    expect(canonicalizeJson({ b: 2, a: { z: true, m: "ok" }, c: undefined })).toBe(
      '{"a":{"m":"ok","z":true},"b":2}',
    );
    expect(normalizeTimestamp(1700000000)).toBe("2023-11-14T22:13:20.000Z");
    expect(buildSchemaReference("funds", "2.1.0", 3)).toBe(
      "https://stellarcred.xyz/schemas/credentials/funds/v2.1.0#vk-3",
    );
    const hex128 = "0x" + "aa".repeat(32) + "bb".repeat(32);
    expect(normalizePublicInputs(hex128)).toEqual(["0x" + "aa".repeat(32), "0x" + "bb".repeat(32)]);
  });
});

describe("verification-receipt-pdf (printable PDF 1.4 compliance generator)", () => {
  it("renders a valid %PDF-1.4 document with exact xref byte offsets and embedded proof data", async () => {
    const kp = await generateReceiptSigningKeyPair("Ed25519");
    const receipt = await createSignedVerificationReceipt(
      {
        transactionHash: SAMPLE_TX_HASH,
        timestamp: "2026-12-24T15:30:00.000Z",
        publicInputs: make64BytePublicInputs(),
        credentialType: "age",
        claim: "age ≥ 18 (verified)",
        holder: SAMPLE_HOLDER,
        issuerId: SAMPLE_ISSUER,
      },
      kp,
    );

    const pdfBytes = renderVerificationReceiptPdf(receipt);
    const pdfText = new TextDecoder("latin1").decode(pdfBytes);

    expect(pdfText.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdfText.endsWith("%%EOF\n")).toBe(true);
    expect(pdfText).toContain("STELLARCRED VERIFICATION RECEIPT");
    expect(pdfText).toContain(SAMPLE_TX_HASH);
    expect(pdfText).toContain("2026-12-24T15:30:00.000Z");
    expect(pdfText).toContain(receipt.schemaReference);
    expect(pdfText).toContain("age >= 18 \\(verified\\)");
    expect(pdfText).toContain(receipt.proof.payloadSha256);

    // Verify startxref points directly to "xref\n" and object 1 offset points to "1 0 obj\n"
    const startXrefMatch = pdfText.match(/startxref\n(\d+)\n%%EOF/);
    expect(startXrefMatch).not.toBeNull();
    const xrefPos = Number(startXrefMatch![1]);
    expect(pdfText.slice(xrefPos, xrefPos + 5)).toBe("xref\n");

    const obj1Entry = pdfText.slice(xrefPos).match(/(\d{10}) 00000 n /);
    expect(obj1Entry).not.toBeNull();
    const obj1Offset = Number(obj1Entry![1]);
    expect(pdfText.slice(obj1Offset, obj1Offset + 8)).toBe("1 0 obj\n");

    expect(buildReceiptFilename(receipt, "pdf")).toBe(
      `stellarcred-receipt-age-2026-12-24-${SAMPLE_TX_HASH.slice(0, 12)}.pdf`,
    );
    expect(buildReceiptFilename(receipt, "jsonld")).toBe(
      `stellarcred-receipt-age-2026-12-24-${SAMPLE_TX_HASH.slice(0, 12)}.jsonld`,
    );
  });

  it("paginates large public-input sets across multiple pages and escapes PDF special chars", async () => {
    expect(escapePdfLiteral("a\\b(c)d ≥ 10")).toBe("a\\\\b\\(c\\)d >= 10");
    const manyInputs = Array.from({ length: 75 }, (_, i) => `0x${i.toString(16).padStart(64, "0")}`);
    const receipt = await createSignedVerificationReceipt({
      transactionHash: SAMPLE_TX_HASH,
      timestamp: "2026-12-24T16:00:00.000Z",
      publicInputs: manyInputs,
      credentialType: "aggregate",
      holder: SAMPLE_HOLDER,
    });
    const pdfText = new TextDecoder("latin1").decode(renderVerificationReceiptPdf(receipt));
    expect(pdfText).toMatch(/\/Type \/Pages \/Kids \[[^\]]+\] \/Count [2-9]/);
    expect(pdfText).toContain("Page 1 of ");
    expect(pdfText).toContain("Page 2 of ");
  });

  it("rejects empty transactionHash or holder when building a receipt", async () => {
    let txErr = false;
    try {
      await createSignedVerificationReceipt({
        transactionHash: "   ",
        publicInputs: [],
        credentialType: "kyc",
        holder: SAMPLE_HOLDER,
      });
    } catch {
      txErr = true;
    }
    expect(txErr).toBe(true);

    let holderErr = false;
    try {
      await createSignedVerificationReceipt({
        transactionHash: SAMPLE_TX_HASH,
        publicInputs: [],
        credentialType: "kyc",
        holder: "",
      });
    } catch {
      holderErr = true;
    }
    expect(holderErr).toBe(true);
  });

  it("detects detached JWS vs signatureValue mismatch and top-level vs evidence drift", async () => {
    const receipt = await createSignedVerificationReceipt({
      transactionHash: SAMPLE_TX_HASH,
      timestamp: "2026-12-24T18:00:00.000Z",
      publicInputs: ["0x01"],
      credentialType: "kyc",
      holder: SAMPLE_HOLDER,
    });

    const drifted = structuredClone(receipt);
    drifted.verificationEvidence.transactionHash = "00" + SAMPLE_TX_HASH.slice(2);
    expect((await verifyVerificationReceipt(drifted)).valid).toBe(false);

    const sigMismatch = structuredClone(receipt);
    sigMismatch.proof.signatureValue = "00".repeat(64);
    expect((await verifyVerificationReceipt(sigMismatch)).valid).toBe(false);
  });
});

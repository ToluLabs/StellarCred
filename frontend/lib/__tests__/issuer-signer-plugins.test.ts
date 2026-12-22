// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  AwsKmsSigner,
  HashiCorpVaultTransitSigner,
  LocalEnvSigner,
  createIssuerSigningPlugin,
  encodeDerEcdsaSignature,
  encodeSpkiSecp256k1PublicKey,
  normalizeCompactSignature,
  normalizeLowSSignature,
  parseDerEcdsaSignature,
  parseSpkiSecp256k1PublicKey,
  resolveConfiguredSignerProvider,
} from "../issuer-signer-plugins";
import { IssuerSigner, resetDefaultIssuerSigner } from "../issuer-signer";

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = SECP256K1_N >> 1n;

// Deterministic test-only secp256k1 key used solely inside simulated KMS/Vault mocks.
const MOCK_HSM_KEY_HEX = "2b".repeat(32);
const MOCK_HSM_KEY_BYTES = Uint8Array.from(Buffer.from(MOCK_HSM_KEY_HEX, "hex"));
const MOCK_HSM_PUB_UNCOMPRESSED = secp256k1.getPublicKey(MOCK_HSM_KEY_BYTES, false);
const MOCK_HSM_PUB_COMPRESSED = secp256k1.getPublicKey(MOCK_HSM_KEY_BYTES, true);
const MOCK_HSM_PUB_COORDS = {
  x: Array.from(MOCK_HSM_PUB_UNCOMPRESSED.slice(1, 33)),
  y: Array.from(MOCK_HSM_PUB_UNCOMPRESSED.slice(33, 65)),
};
const MOCK_HSM_SPKI_DER = encodeSpkiSecp256k1PublicKey(MOCK_HSM_PUB_COORDS);
const MOCK_HSM_SPKI_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  Buffer.from(MOCK_HSM_SPKI_DER).toString("base64"),
  "-----END PUBLIC KEY-----",
].join("\n");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n;
  for (let i = 0; i < bytes.length; i++) out = (out << 8n) | BigInt(bytes[i]);
  return out;
}

function be32(v: bigint): Uint8Array {
  const b = new Uint8Array(32);
  let cur = v;
  for (let i = 31; i >= 0; i--) {
    b[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return b;
}

function buildCompressedSpkiDer(compressed33: Uint8Array): Uint8Array {
  // SEQUENCE (0x36 = 54 bytes) { AlgorithmIdentifier (18 bytes), BIT STRING (36 bytes) }
  const prefix = Uint8Array.from([
    0x30, 0x36,
    0x30, 0x10,
    0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x0a,
    0x03, 0x22, 0x00,
  ]);
  const out = new Uint8Array(prefix.length + compressed33.length);
  out.set(prefix, 0);
  out.set(compressed33, prefix.length);
  return out;
}

describe("DER & SPKI cryptographic helpers (#1084)", () => {
  it("round-trips DER ECDSA signatures and canonicalizes high-S values to low-S", () => {
    const digest = Uint8Array.from(createHash("sha256").update("stellarcred-test-digest").digest());
    const compactLow = Uint8Array.from(
      secp256k1.sign(digest, MOCK_HSM_KEY_BYTES, { prehash: false }),
    );
    const r = bytesToBigInt(compactLow.subarray(0, 32));
    const lowS = bytesToBigInt(compactLow.subarray(32, 64));
    expect(lowS <= SECP256K1_HALF_N).toBe(true);

    // Construct the equivalent high-S signature (N - lowS) as KMS/Vault may emit.
    const highS = SECP256K1_N - lowS;
    expect(highS > SECP256K1_HALF_N).toBe(true);
    const compactHigh = new Uint8Array(64);
    compactHigh.set(be32(r), 0);
    compactHigh.set(be32(highS), 32);

    const derHigh = encodeDerEcdsaSignature(compactHigh);
    const normalized = parseDerEcdsaSignature(derHigh);

    expect(normalized).toEqual(compactLow);
    expect(
      secp256k1.verify(normalized, digest, MOCK_HSM_PUB_UNCOMPRESSED, { prehash: false }),
    ).toBe(true);
    expect(normalizeCompactSignature(compactHigh)).toEqual(compactLow);
  });

  it("rejects malformed DER signatures and out-of-range scalars", () => {
    expect(() => parseDerEcdsaSignature(new Uint8Array([0x31, 0x00]))).toThrow(/expected tag/);
    expect(() => parseDerEcdsaSignature(new Uint8Array([0x30, 0x02, 0x02, 0x00]))).toThrow(
      /Malformed DER/,
    );
    expect(() => normalizeLowSSignature(0n, 1n)).toThrow(/out of secp256k1 order range/);
    expect(() => normalizeLowSSignature(1n, SECP256K1_N)).toThrow(/out of secp256k1 order range/);
  });

  it("parses uncompressed DER, PEM, and compressed SEC1 secp256k1 SPKI public keys", () => {
    expect(parseSpkiSecp256k1PublicKey(MOCK_HSM_SPKI_DER)).toEqual(MOCK_HSM_PUB_COORDS);
    expect(parseSpkiSecp256k1PublicKey(MOCK_HSM_SPKI_PEM)).toEqual(MOCK_HSM_PUB_COORDS);

    const compressedSpki = buildCompressedSpkiDer(MOCK_HSM_PUB_COMPRESSED);
    expect(parseSpkiSecp256k1PublicKey(compressedSpki)).toEqual(MOCK_HSM_PUB_COORDS);
  });

  it("rejects non-secp256k1 curve OIDs (e.g. P-256) in SPKI keys", () => {
    const badCurve = new Uint8Array(MOCK_HSM_SPKI_DER);
    badCurve[19] = 0x0b;
    expect(() => parseSpkiSecp256k1PublicKey(badCurve)).toThrow(/Unsupported elliptic curve/);
  });
});

describe("AwsKmsSigner (#1084)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("signs raw 32-byte digests via AWS SigV4 KMS Sign API and retrieves/caches public key", async () => {
    const digest = Uint8Array.from(createHash("sha256").update("kms-commitment-digest").digest());
    const rawSig = Uint8Array.from(secp256k1.sign(digest, MOCK_HSM_KEY_BYTES, { prehash: false }));
    const derSig = encodeDerEcdsaSignature(rawSig);

    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      const target = headers["X-Amz-Target"];
      expect(headers["Authorization"]).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLEKEYID\/\d{8}\/us-east-1\/kms\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/,
      );
      expect(headers["X-Amz-Security-Token"]).toBe("test-session-token-secret");

      if (target === "TrentService.GetPublicKey") {
        return jsonResponse({
          KeySpec: "ECC_SECG_P256K1",
          PublicKey: Buffer.from(MOCK_HSM_SPKI_DER).toString("base64"),
        });
      }

      if (target === "TrentService.Sign") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.KeyId).toBe("arn:aws:kms:us-east-1:123456789012:key/issuer-key");
        expect(body.MessageType).toBe("DIGEST");
        expect(body.SigningAlgorithm).toBe("ECDSA_SHA_256");
        expect(body.Message).toBe(Buffer.from(digest).toString("base64"));
        return jsonResponse({
          Signature: Buffer.from(derSig).toString("base64"),
        });
      }

      throw new Error(`Unexpected target: ${target}`);
    });
    vi.stubGlobal("fetch", mockFetch);

    const signer = new AwsKmsSigner({
      keyId: "arn:aws:kms:us-east-1:123456789012:key/issuer-key",
      region: "us-east-1",
      accessKeyId: "AKIAEXAMPLEKEYID",
      secretAccessKey: "SUPER_SECRET_AWS_KEY_VALUE",
      sessionToken: "test-session-token-secret",
    });

    const pub1 = await signer.getPublicKey();
    const pub2 = await signer.getPublicKey();
    expect(pub1).toEqual(MOCK_HSM_PUB_COORDS);
    expect(pub2).toEqual(MOCK_HSM_PUB_COORDS);

    const sig = await signer.signDigest(digest);
    expect(sig).toHaveLength(64);
    expect(secp256k1.verify(sig, digest, MOCK_HSM_PUB_UNCOMPRESSED, { prehash: false })).toBe(true);
    // 1 GetPublicKey (cached on 2nd call) + 1 Sign = 2 network calls.
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(await signer.healthCheck()).toBe(true);
  });

  it("retries transient 503 responses and never leaks AWS credentials in errors or serialization", async () => {
    const secret = "TOP_SECRET_AWS_ACCESS_KEY_999";
    const session = "TOP_SECRET_SESSION_TOKEN_888";
    const signer = new AwsKmsSigner({
      keyId: "alias/stellarcred-issuer",
      region: "eu-west-1",
      accessKeyId: "AKIAFAKE",
      secretAccessKey: secret,
      sessionToken: session,
      maxRetries: 1,
    });

    // Zero credential leakage via JSON.stringify, Object.values, or toString
    expect(JSON.stringify(signer)).not.toContain(secret);
    expect(JSON.stringify(signer)).not.toContain(session);
    expect(String(signer)).not.toContain(secret);
    expect(Object.values(signer).join(" ")).not.toContain(secret);

    // Retry transient 503 -> 200
    const retryFetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ __type: "ServiceUnavailableException" }, 503))
      .mockResolvedValueOnce(
        jsonResponse({
          KeySpec: "ECC_SECG_P256K1",
          PublicKey: Buffer.from(MOCK_HSM_SPKI_DER).toString("base64"),
        }),
      );
    vi.stubGlobal("fetch", retryFetch);

    const pub = await signer.getPublicKey();
    expect(pub).toEqual(MOCK_HSM_PUB_COORDS);
    expect(retryFetch).toHaveBeenCalledTimes(2);

    // Non-retryable 400 fails immediately without leaking secrets
    signer.clearPublicKeyCache();
    const failFetch = vi
      .fn()
      .mockResolvedValue(jsonResponse({ __type: "AccessDeniedException", message: "denied" }, 400));
    vi.stubGlobal("fetch", failFetch);

    let caughtError: Error | null = null;
    try {
      await signer.getPublicKey();
    } catch (err) {
      caughtError = err as Error;
    }
    expect(caughtError?.message).toMatch(/AccessDeniedException/);
    expect(caughtError?.message).not.toContain(secret);
    expect(caughtError?.message).not.toContain(session);
    expect(failFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects non-32-byte digests and non-secp256k1 KMS key specs", async () => {
    const signer = new AwsKmsSigner({
      keyId: "alias/test",
      region: "us-east-1",
      accessKeyId: "AKIAFAKE",
      secretAccessKey: "secret",
    });

    await expect(signer.signDigest(new Uint8Array(16))).rejects.toThrow(/Expected 32-byte/);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          KeySpec: "ECC_NIST_P256",
          PublicKey: Buffer.from(MOCK_HSM_SPKI_DER).toString("base64"),
        }),
      ),
    );
    await expect(signer.getPublicKey()).rejects.toThrow(/ECC_SECG_P256K1/);
  });
});

describe("HashiCorpVaultTransitSigner (#1084)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("signs prehashed 32-byte digests via Vault Transit and parses PEM public keys", async () => {
    const digest = Uint8Array.from(createHash("sha256").update("vault-commitment-digest").digest());
    const rawSig = Uint8Array.from(secp256k1.sign(digest, MOCK_HSM_KEY_BYTES, { prehash: false }));
    const derSig = encodeDerEcdsaSignature(rawSig);

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      if (url.endsWith("/v1/sys/health")) {
        return jsonResponse({ initialized: true }, 200);
      }

      expect(headers["X-Vault-Token"]).toBe("hvs.super-secret-vault-token");
      expect(headers["X-Vault-Namespace"]).toBe("prod/issuers");

      if (url.endsWith("/v1/transit/keys/stellarcred-issuer")) {
        return jsonResponse({
          data: {
            latest_version: 2,
            keys: {
              "2": { public_key: MOCK_HSM_SPKI_PEM },
            },
          },
        });
      }

      if (url.endsWith("/v1/transit/sign/stellarcred-issuer")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.prehashed).toBe(true);
        expect(body.input).toBe(Buffer.from(digest).toString("base64"));
        expect(body.marshaling_algorithm).toBe("asn1");
        return jsonResponse({
          data: {
            signature: `vault:v2:${Buffer.from(derSig).toString("base64")}`,
          },
        });
      }

      throw new Error(`Unexpected Vault URL: ${url}`);
    });
    vi.stubGlobal("fetch", mockFetch);

    const signer = new HashiCorpVaultTransitSigner({
      address: "https://vault.internal:8200/",
      token: "hvs.super-secret-vault-token",
      keyName: "stellarcred-issuer",
      mountPath: "transit",
      namespace: "prod/issuers",
    });

    const pub = await signer.getPublicKey();
    expect(pub).toEqual(MOCK_HSM_PUB_COORDS);

    const sig = await signer.signDigest(digest);
    expect(sig).toHaveLength(64);
    expect(secp256k1.verify(sig, digest, MOCK_HSM_PUB_UNCOMPRESSED, { prehash: false })).toBe(true);
    expect(await signer.healthCheck()).toBe(true);
  });

  it("supports raw 64-byte JWS signatures, retries 429, and never leaks Vault tokens", async () => {
    const token = "hvs.never-expose-this-token-12345";
    const digest = Uint8Array.from(createHash("sha256").update("vault-jws-digest").digest());
    const rawSig = Uint8Array.from(secp256k1.sign(digest, MOCK_HSM_KEY_BYTES, { prehash: false }));

    const signer = new HashiCorpVaultTransitSigner({
      address: "https://vault.internal:8200",
      token,
      keyName: "issuer-k1",
      keyVersion: 3,
      maxRetries: 1,
    });

    expect(JSON.stringify(signer)).not.toContain(token);
    expect(String(signer)).not.toContain(token);
    expect(Object.values(signer).join(" ")).not.toContain(token);

    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(
        jsonResponse({
          data: { signature: `vault:v3:${Buffer.from(rawSig).toString("base64")}` },
        }),
      );
    vi.stubGlobal("fetch", mockFetch);

    const sig = await signer.signDigest(digest);
    expect(sig).toEqual(rawSig);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Malformed signature format rejected cleanly without leaking token
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ data: { signature: "not-a-vault-sig" } })),
    );
    await expect(signer.signDigest(digest)).rejects.toThrow(/Malformed Vault Transit signature/);
  });
});

describe("createIssuerSigningPlugin factory & IssuerSigner integration (#1084)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    resetDefaultIssuerSigner();
    delete process.env.ISSUER_SIGNER_PROVIDER;
    delete process.env.AWS_KMS_KEY_ID;
    delete process.env.AWS_KMS_REGION;
    delete process.env.AWS_REGION;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_SESSION_TOKEN;
    delete process.env.VAULT_ADDR;
    delete process.env.VAULT_TOKEN;
    delete process.env.VAULT_TRANSIT_KEY_NAME;
    delete process.env.VAULT_TRANSIT_MOUNT_PATH;
    delete process.env.VAULT_TRANSIT_KEY_VERSION;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetDefaultIssuerSigner();
    vi.restoreAllMocks();
  });

  it("selects aws-kms, vault-transit, or local from environment configuration", () => {
    expect(resolveConfiguredSignerProvider()).toBe("local");

    process.env.AWS_KMS_KEY_ID = "alias/issuer";
    process.env.AWS_REGION = "us-west-2";
    process.env.AWS_ACCESS_KEY_ID = "AKIA123";
    process.env.AWS_SECRET_ACCESS_KEY = "secret123";
    expect(resolveConfiguredSignerProvider()).toBe("aws-kms");
    const kms = createIssuerSigningPlugin();
    expect(kms).toBeInstanceOf(AwsKmsSigner);

    delete process.env.AWS_KMS_KEY_ID;
    process.env.ISSUER_SIGNER_PROVIDER = "vault-transit";
    process.env.VAULT_ADDR = "https://vault.example:8200";
    process.env.VAULT_TOKEN = "hvs.token";
    process.env.VAULT_TRANSIT_KEY_NAME = "stellarcred-k1";
    const vault = createIssuerSigningPlugin();
    expect(vault).toBeInstanceOf(HashiCorpVaultTransitSigner);

    const local = createIssuerSigningPlugin({
      provider: "local",
      privateKeyHex: MOCK_HSM_KEY_HEX,
    });
    expect(local).toBeInstanceOf(LocalEnvSigner);

    process.env.ISSUER_SIGNER_PROVIDER = "unsupported-hsm";
    expect(() => resolveConfiguredSignerProvider()).toThrow(/Unsupported ISSUER_SIGNER_PROVIDER/);
  });

  it("issues verifiable credentials end-to-end through IssuerSigner backed by AwsKmsSigner", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        const target = headers["X-Amz-Target"];
        if (target === "TrentService.GetPublicKey") {
          return jsonResponse({
            KeySpec: "ECC_SECG_P256K1",
            PublicKey: Buffer.from(MOCK_HSM_SPKI_DER).toString("base64"),
          });
        }
        const body = JSON.parse(String(init?.body)) as { Message: string };
        const digest = Uint8Array.from(Buffer.from(body.Message, "base64"));
        const rawSig = Uint8Array.from(
          secp256k1.sign(digest, MOCK_HSM_KEY_BYTES, { prehash: false }),
        );
        return jsonResponse({
          Signature: Buffer.from(encodeDerEcdsaSignature(rawSig)).toString("base64"),
        });
      }),
    );

    const kmsPlugin = new AwsKmsSigner({
      keyId: "alias/stellarcred-prod",
      region: "us-east-1",
      accessKeyId: "AKIA123",
      secretAccessKey: "secret-key-never-in-memory-as-issuer-privkey",
    });

    const issuerSigner = new IssuerSigner(kmsPlugin);
    expect(issuerSigner.plugin?.provider).toBe("aws-kms");

    const pubBytes = await issuerSigner.issuerPubkeyBytes();
    expect(pubBytes).toHaveLength(64);

    const credential = await issuerSigner.issueCredential({
      type: "kyc",
      holder: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      issuerId: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBHF2",
      issuerName: "Enterprise KMS Issuer",
    });

    const digest = be32(BigInt(credential.commitment));
    const pub = new Uint8Array([0x04, ...credential.issuerPubX, ...credential.issuerPubY]);
    expect(secp256k1.verify(Uint8Array.from(credential.sig), digest, pub, { prehash: false })).toBe(
      true,
    );
  });
});

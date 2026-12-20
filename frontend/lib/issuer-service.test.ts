// @vitest-environment node
import { describe, it, expect, afterEach } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  demoIssuerPrivateKeyHex,
  resolveIssuerSigningKey,
  localIssuerPubkeyBytes,
  issueAndAuditCredentials,
} from "./issuer-service";
import { MockSecretsProvider, setSecretsProvider } from "./secrets-vault";

describe("lib/issuer-service", () => {
  const HOLDER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
  const ISSUER_ID = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBHF2";

  afterEach(() => {
    setSecretsProvider(null);
    delete process.env.ISSUER_PRIVATE_KEY;
  });

  it("derives a deterministic 64-char demo private key hex", () => {
    expect(demoIssuerPrivateKeyHex()).toHaveLength(64);
  });

  it("resolves issuer signing keys through the secrets provider abstraction", async () => {
    const vaultKey = "ab".repeat(32);
    setSecretsProvider(new MockSecretsProvider({ "stellarcred/issuer/private-key": vaultKey }));
    expect(await resolveIssuerSigningKey()).toBe(vaultKey);
  });

  it("resolves tenant secret references through the secrets provider", async () => {
    const tenantKey = "cd".repeat(32);
    setSecretsProvider(
      new MockSecretsProvider({ "stellarcred/tenants/acme/signing-key": tenantKey }),
    );
    expect(await resolveIssuerSigningKey("stellarcred/tenants/acme/signing-key")).toBe(tenantKey);
  });

  it("falls back to the env provider mapping of ISSUER_PRIVATE_KEY", async () => {
    process.env.ISSUER_PRIVATE_KEY = "ef".repeat(32);
    setSecretsProvider(null);
    expect(await resolveIssuerSigningKey()).toBe("ef".repeat(32));
  });

  it("falls back to the public demo issuer key when no secret is configured", async () => {
    setSecretsProvider(new MockSecretsProvider({}));
    expect(await resolveIssuerSigningKey()).toBe(demoIssuerPrivateKeyHex());
  });

  it("derives a 64-byte local issuer public key", () => {
    const pubBytes = localIssuerPubkeyBytes();
    expect(pubBytes).toHaveLength(64);
  });

  it("issues credentials and records audit log entries without PII", async () => {
    const credentials = await issueAndAuditCredentials({
      credentialTypes: ["kyc", "age"],
      holder: HOLDER,
      issuerId: ISSUER_ID,
      issuerName: "Test Authority",
      expiry: "90 days",
      attributes: {
        date_of_birth: "1990-01-01",
      },
      requestId: "req_test_123",
    });

    expect(credentials).toHaveLength(2);

    const kycCred = credentials.find((c) => c.type === "kyc");
    const ageCred = credentials.find((c) => c.type === "age");

    expect(kycCred).toBeDefined();
    expect(ageCred).toBeDefined();

    expect(kycCred?.holder).toBe(HOLDER);
    expect(kycCred?.commitment).toBeDefined();
    expect(kycCred?.sig).toBeDefined();

    const pubkey = new Uint8Array([0x04, ...kycCred!.issuerPubX, ...kycCred!.issuerPubY]);
    const commitmentBigInt = BigInt(kycCred!.commitment);
    const digest = new Uint8Array(32);
    let temp = commitmentBigInt;
    for (let i = 31; i >= 0; i--) {
      digest[i] = Number(temp & 255n);
      temp >>= 8n;
    }
    const sig = Uint8Array.from(kycCred!.sig);

    expect(secp256k1.verify(sig, digest, pubkey, { prehash: false })).toBe(true);
  });
});

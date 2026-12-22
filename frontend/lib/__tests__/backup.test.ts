import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeploymentRef } from "../deployment";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const MAINNET_PASSPHRASE = "Public Global Stellar Network ; September 2015";

const CURRENT_CONTRACTS = {
  issuerRegistry: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMOCKR",
  credentialVerifier: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMOCKV",
  proofRegistry: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMOCKP",
  gatedPool: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMOCKG",
};

vi.mock("../stellar", () => ({
  NETWORK: "testnet",
  NETWORK_PASSPHRASE: TESTNET_PASSPHRASE,
  CONTRACTS: { ...CURRENT_CONTRACTS },
  CREDENTIAL_TYPES: [
    "kyc",
    "age",
    "jurisdiction",
    "income",
    "funds",
    "accreditation",
    "employment",
  ],
}));

const {
  MIN_BACKUP_PASSPHRASE_LENGTH,
  MIN_BACKUP_PBKDF2_ITERATIONS,
  MAX_BACKUP_PBKDF2_ITERATIONS,
  VAULT_BACKUP_FORMAT,
  assessBackupPassphrase,
  assertValidBackupEnvelope,
  createEncryptedBackup,
  decryptBackup,
  mergeCredentials,
  parseEncryptedBackupJson,
  restoreEncryptedBackup,
} = await import("../backup");
const { CREDENTIALS_STORAGE_KEY } = await import("../credential");
const { openWithPassphrase, decodeB64, encodeB64Url } = await import("../credential-crypto");
const { STORAGE_KEYS } = await import("../storage-keys");

const PASSPHRASE = "correct horse battery staple";
function deploymentRef(networkPassphrase: string): DeploymentRef {
  return {
    network: networkPassphrase === TESTNET_PASSPHRASE ? "testnet" : "mainnet",
    networkPassphrase,
    contracts: { ...CURRENT_CONTRACTS },
  };
}

function storedCredential(deployment?: unknown, overrides?: Record<string, unknown>) {
  return {
    type: "kyc",
    title: "KYC Complete",
    claim: "identity verified",
    issuer: "Test Issuer",
    issuerId: "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXY234",
    holder: "GTESTHOLDER",
    value: "0x1234",
    salt: "0xabcd",
    commitment: "0xdeadbeef",
    sig: Array(64).fill(7),
    issuerPubX: Array(32).fill(1),
    issuerPubY: Array(32).fill(2),
    issuedAt: 1700000000,
    expiry: "30 days",
    ...(deployment ? { deployment } : {}),
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("assessBackupPassphrase (#1043)", () => {
  it("rejects empty, whitespace-only, and short passphrases", () => {
    expect(assessBackupPassphrase("")).toEqual({
      valid: false,
      strength: "weak",
      reason: "Passphrase must not be empty",
    });
    expect(assessBackupPassphrase("   ")).toEqual({
      valid: false,
      strength: "weak",
      reason: "Passphrase must not be empty",
    });
    const shortRes = assessBackupPassphrase("short");
    expect(shortRes.valid).toBe(false);
    expect(shortRes.strength).toBe("weak");
    expect(shortRes.reason).toContain(String(MIN_BACKUP_PASSPHRASE_LENGTH));
  });

  it("classifies valid passphrases as fair or strong", () => {
    expect(assessBackupPassphrase("abcdefgh")).toEqual({ valid: true, strength: "fair" });
    expect(assessBackupPassphrase("Str0ng!Pass12")).toEqual({ valid: true, strength: "strong" });
    expect(assessBackupPassphrase(PASSPHRASE)).toEqual({ valid: true, strength: "strong" });
  });
});

describe("createEncryptedBackup", () => {
  it("emits a version-3 consolidated envelope with >= 100k PBKDF2 iterations and deployment metadata", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([storedCredential()]));
    const backup = await createEncryptedBackup(PASSPHRASE);
    expect(backup.version).toBe(3);
    expect(backup.kdf).toBe("PBKDF2-SHA256");
    expect(backup.iterations).toBe(600_000);
    expect(backup.iterations).toBeGreaterThanOrEqual(MIN_BACKUP_PBKDF2_ITERATIONS);
    expect(backup.format).toBe(VAULT_BACKUP_FORMAT);
    expect(backup.credentialCount).toBe(1);
    expect(typeof backup.exportedAt).toBe("string");
    expect(backup.deployment).toEqual(deploymentRef(TESTNET_PASSPHRASE));
  });

  it("uses fresh random salt and IV on every export so identical vaults produce distinct ciphertexts", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([storedCredential()]));
    const first = await createEncryptedBackup(PASSPHRASE);
    const second = await createEncryptedBackup(PASSPHRASE);

    expect(first.salt).not.toBe(second.salt);
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);
    expect(decodeB64(first.salt)).toHaveLength(16);
    expect(decodeB64(first.iv)).toHaveLength(12);
  });

  it("rejects empty or too-short passphrases before sealing", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([storedCredential()]));
    await expect(createEncryptedBackup("")).rejects.toThrow("Passphrase must not be empty");
    await expect(createEncryptedBackup("1234567")).rejects.toThrow(/at least 8 characters/);
  });

  it("omits opted-out PII fields from the encrypted backup payload", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([storedCredential()]));
    localStorage.setItem(
      STORAGE_KEYS.EXPORT_VISIBILITY,
      JSON.stringify({ value: false, holder: true }),
    );

    const backup = await createEncryptedBackup(PASSPHRASE);
    const exported = JSON.parse(await openWithPassphrase(backup, PASSPHRASE)) as Record<
      string,
      unknown
    >[];

    expect(exported[0]).not.toHaveProperty("value");
    expect(exported[0]).toHaveProperty("holder", "GTESTHOLDER");
  });
});

describe("encrypted vault security & integrity (#1043)", () => {
  it("round-trips multiple credentials and handles empty vaults cleanly", async () => {
    // Empty vault round-trip
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([]));
    const emptyBackup = await createEncryptedBackup(PASSPHRASE);
    expect(emptyBackup.credentialCount).toBe(0);
    expect(await decryptBackup(emptyBackup, PASSPHRASE)).toEqual([]);

    // Multi-credential round-trip
    const c1 = storedCredential(undefined, { type: "kyc", commitment: "0x1111" });
    const c2 = storedCredential(undefined, { type: "age", commitment: "0x2222", value: "10000" });
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([c1, c2]));

    const backup = await createEncryptedBackup(PASSPHRASE);
    const restored = await decryptBackup(backup, PASSPHRASE);
    expect(restored).toHaveLength(2);
    expect(restored.map((c) => c.commitment).sort()).toEqual(["0x1111", "0x2222"]);
  });

  it("rejects wrong passphrase on v3 vault backups", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([storedCredential()]));
    const backup = await createEncryptedBackup(PASSPHRASE);

    await expect(decryptBackup(backup, "wrong passphrase value")).rejects.toThrow(
      "Wrong passphrase or corrupted backup",
    );
  });

  it("rejects tampered ciphertext and tampered IV via AES-256-GCM authentication tag", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([storedCredential()]));
    const backup = await createEncryptedBackup(PASSPHRASE);

    const ctBytes = decodeB64(backup.ciphertext);
    ctBytes[0] ^= 0xff;
    const tamperedCt = { ...backup, ciphertext: encodeB64Url(ctBytes) };
    await expect(decryptBackup(tamperedCt, PASSPHRASE)).rejects.toThrow(
      "Wrong passphrase or corrupted backup",
    );

    const ivBytes = decodeB64(backup.iv);
    ivBytes[0] ^= 0x01;
    const tamperedIv = { ...backup, iv: encodeB64Url(ivBytes) };
    await expect(decryptBackup(tamperedIv, PASSPHRASE)).rejects.toThrow(
      "Wrong passphrase or corrupted backup",
    );
  });

  it("enforces PBKDF2 iteration floor (>= 100,000) and DoS ceiling on import", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([storedCredential()]));
    const backup = await createEncryptedBackup(PASSPHRASE);

    await expect(
      decryptBackup({ ...backup, iterations: MIN_BACKUP_PBKDF2_ITERATIONS - 1 }, PASSPHRASE),
    ).rejects.toThrow(/Invalid PBKDF2 iteration count/);

    await expect(
      decryptBackup({ ...backup, iterations: MAX_BACKUP_PBKDF2_ITERATIONS + 1 }, PASSPHRASE),
    ).rejects.toThrow(/Invalid PBKDF2 iteration count/);

    await expect(decryptBackup({ ...backup, iterations: Number.NaN }, PASSPHRASE)).rejects.toThrow(
      /Invalid PBKDF2 iteration count/,
    );

    await expect(decryptBackup({ ...backup, iterations: 150_000.5 }, PASSPHRASE)).rejects.toThrow(
      /Invalid PBKDF2 iteration count/,
    );
  });

  it("rejects malformed backup JSON, RAW KDF envelopes, and missing fields", () => {
    expect(() => parseEncryptedBackupJson("not json")).toThrow();
    expect(() => assertValidBackupEnvelope(null)).toThrow(/expected a JSON object/);
    expect(() => assertValidBackupEnvelope([])).toThrow(/expected a JSON object/);
    expect(() =>
      assertValidBackupEnvelope({ version: 3, kdf: "RAW", salt: "aa", iv: "bb", ciphertext: "cc" }),
    ).toThrow(/Unsupported backup KDF/);
    expect(() =>
      assertValidBackupEnvelope({ version: 3, kdf: "PBKDF2-SHA256", iv: "bb", ciphertext: "cc" }),
    ).toThrow(/missing salt/);
    expect(() =>
      assertValidBackupEnvelope({ version: 3, kdf: "PBKDF2-SHA256", salt: "aa", ciphertext: "cc" }),
    ).toThrow(/missing IV/);
    expect(() =>
      assertValidBackupEnvelope({ version: 3, kdf: "PBKDF2-SHA256", salt: "aa", iv: "bb" }),
    ).toThrow(/missing ciphertext/);
  });

  it("restores credentials end-to-end from serialized JSON via restoreEncryptedBackup", async () => {
    const cred = storedCredential(deploymentRef(TESTNET_PASSPHRASE), { commitment: "0xabc123" });
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([cred]));
    const exportedJson = JSON.stringify(await createEncryptedBackup(PASSPHRASE));

    // Simulate clearing browser storage or moving to a new device.
    localStorage.clear();

    const result = await restoreEncryptedBackup(exportedJson, PASSPHRASE);
    expect(result.restoredCount).toBe(1);
    expect(result.credentials).toHaveLength(1);
    expect(result.credentials[0].commitment).toBe("0xabc123");
  });
});

// ---- backward compatibility with pre-#547 backup files -----------------------

function toLegacyBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** Encrypts like the old backup.ts did, at the given KDF cost, in standard base64. */
async function makeLegacyEnvelope(
  payload: unknown,
  passphrase: string,
  version: 1 | 2,
  iterations: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      new TextEncoder().encode(JSON.stringify(payload)),
    ),
  );
  const env: Record<string, unknown> = {
    version,
    salt: toLegacyBase64(salt),
    iv: toLegacyBase64(iv),
    ciphertext: toLegacyBase64(ciphertext),
  };
  if (version === 2) env.iterations = iterations;
  return env;
}

describe("decryptBackup legacy envelopes (#547 backward compatibility)", () => {
  it("decrypts a v1 backup (100k iterations, no iterations field)", async () => {
    const cred = storedCredential();
    const legacy = await makeLegacyEnvelope([cred], PASSPHRASE, 1, 100_000);

    const restored = await decryptBackup(legacy, PASSPHRASE);
    expect(restored).toHaveLength(1);
    expect(restored[0].commitment).toBe(cred.commitment);
  });

  it("decrypts a v2 backup (explicit iteration count)", async () => {
    const cred = storedCredential();
    const legacy = await makeLegacyEnvelope([cred], PASSPHRASE, 2, 600_000);

    const restored = await decryptBackup(legacy, PASSPHRASE);
    expect(restored[0].commitment).toBe(cred.commitment);
  });

  it("still rejects a wrong passphrase on legacy envelopes", async () => {
    const legacy = await makeLegacyEnvelope([storedCredential()], PASSPHRASE, 1, 100_000);
    await expect(decryptBackup(legacy, "not-the-passphrase")).rejects.toThrow(
      "Wrong passphrase or corrupted backup",
    );
  });

  it("rejects an unknown future version", async () => {
    const legacy = await makeLegacyEnvelope([storedCredential()], PASSPHRASE, 2, 100_000);
    legacy.version = 9;
    await expect(decryptBackup(legacy, PASSPHRASE)).rejects.toThrow("Unsupported backup version");
  });
});

describe("decryptBackup cross-deployment guard (#545)", () => {
  it("rejects a backup whose envelope deployment is on another network", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([storedCredential()]));
    const backup = await createEncryptedBackup(PASSPHRASE);
    backup.deployment = deploymentRef(MAINNET_PASSPHRASE);

    await expect(decryptBackup(backup, PASSPHRASE)).rejects.toThrow(
      /belongs to another deployment/,
    );
  });

  it("rejects a backup whose credentials carry a foreign deployment even without the envelope field", async () => {
    localStorage.setItem(
      CREDENTIALS_STORAGE_KEY,
      JSON.stringify([storedCredential(deploymentRef(MAINNET_PASSPHRASE))]),
    );
    const backup = await createEncryptedBackup(PASSPHRASE);
    // Simulate an envelope written by an older exporter that predates the
    // plaintext deployment field — the per-credential check must still fire.
    delete (backup as { deployment?: unknown }).deployment;

    await expect(decryptBackup(backup, PASSPHRASE)).rejects.toThrow(
      /belongs to another deployment/,
    );
  });

  it("round-trips a backup from this deployment", async () => {
    const cred = storedCredential(deploymentRef(TESTNET_PASSPHRASE));
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([cred]));
    const backup = await createEncryptedBackup(PASSPHRASE);

    const restored = await decryptBackup(backup, PASSPHRASE);
    expect(restored).toHaveLength(1);
    expect(restored[0].commitment).toBe(cred.commitment);
  });
});

describe("mergeCredentials cross-deployment guard (#545)", () => {
  it("refuses to merge a foreign-deployment credential", async () => {
    localStorage.setItem(CREDENTIALS_STORAGE_KEY, JSON.stringify([]));
    await expect(
      mergeCredentials([storedCredential(deploymentRef(MAINNET_PASSPHRASE)) as never]),
    ).rejects.toThrow(/belongs to another deployment/);
  });
});

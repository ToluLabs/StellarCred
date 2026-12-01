import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eraseCredentials } from "@/lib/credential-erasure";
import {
  isCredentialStoreUnlocked,
  loadCredentials,
  saveCredential,
  unlockCredentialStore,
  type Credential,
} from "@/lib/credential";
import * as credentialModule from "@/lib/credential";
import { STORAGE_KEYS } from "@/lib/storage-keys";

const SECRET_VALUE = "1990-01-01-secret-dob";
const SECRET_SALT = "0xdeadbeefcafebabe1234";

function makeCredential(): Credential {
  return {
    type: "age",
    title: "Age Verified",
    claim: "age >= 18",
    issuer: "StellarCred Authority",
    issuerId: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBHF2",
    holder: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    value: "9301",
    salt: SECRET_SALT,
    commitment: "0x1111222233334444",
    sig: [1, 2, 3],
    issuerPubX: [4],
    issuerPubY: [5],
    issuedAt: 1_700_000_000,
    expiry: "90 days",
  };
}

describe("credential-erasure", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    credentialModule.lockCredentialStore();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    credentialModule.lockCredentialStore();
    vi.restoreAllMocks();
  });

  it("removes only credential-related data and preserves wallet, preferences, and unrelated storage", async () => {
    const unrelatedData = {
      [STORAGE_KEYS.WALLET_ID]: "freighter",
      [STORAGE_KEYS.THEME]: "dark",
      [STORAGE_KEYS.ONBOARDING]: JSON.stringify({ completed: true }),
      [STORAGE_KEYS.ONBOARDING_LEGACY]: "1",
      [STORAGE_KEYS.ONBOARDING_NUDGE_DISMISSED]: "1",
      [STORAGE_KEYS.EXPORT_VISIBILITY]: JSON.stringify({ hidden: ["salt"] }),
      [STORAGE_KEYS.PROOF_CACHE]: JSON.stringify({ cached: true }),
      [STORAGE_KEYS.PORTFOLIO_ACCOUNTS]: JSON.stringify([{ address: "GAAA" }]),
      [STORAGE_KEYS.ACTIVE_PORTFOLIO_ACCOUNT]: "GAAA",
      "proofTimeline:0x1111": JSON.stringify([{ step: "proved" }]),
      "preferred-locale": "en",
      "unrelated-app-key": "keep-me",
    };

    for (const [key, val] of Object.entries(unrelatedData)) {
      localStorage.setItem(key, val);
    }
    localStorage.setItem(
      STORAGE_KEYS.CREDENTIALS,
      JSON.stringify({ ciphertext: SECRET_VALUE, salt: SECRET_SALT }),
    );
    sessionStorage.setItem("stellarcred:credential-cache", JSON.stringify({ salt: SECRET_SALT }));
    sessionStorage.setItem("stellarcred:wallet-session", "active-session-token");
    sessionStorage.setItem("unrelated-session", "keep-session");

    const result = await eraseCredentials();

    expect(result.success).toBe(true);
    expect(result.memoryLocked).toBe(true);
    expect(result.locationsRemoved).toBe(2);
    expect(result.failures).toEqual([]);
    expect(result.perLocation[STORAGE_KEYS.CREDENTIALS]).toMatchObject({
      storage: "localStorage",
      hadData: true,
      removed: true,
    });
    expect(result.perLocation["stellarcred:credential-cache"]).toMatchObject({
      storage: "sessionStorage",
      hadData: true,
      removed: true,
    });

    // Credential stores must be gone
    expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).toBeNull();
    expect(sessionStorage.getItem("stellarcred:credential-cache")).toBeNull();

    // Wallet, preferences, proof cache, timelines, and unrelated storage must remain untouched
    for (const [key, val] of Object.entries(unrelatedData)) {
      expect(localStorage.getItem(key)).toBe(val);
    }
    expect(sessionStorage.getItem("stellarcred:wallet-session")).toBe("active-session-token");
    expect(sessionStorage.getItem("unrelated-session")).toBe("keep-session");
  });

  it("locks the in-memory credential encryption key after erasure", async () => {
    await unlockCredentialStore("strong-passphrase");
    expect(isCredentialStoreUnlocked()).toBe(true);
    await saveCredential(makeCredential());
    expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).not.toBeNull();

    const result = await eraseCredentials();

    expect(result.success).toBe(true);
    expect(result.memoryLocked).toBe(true);
    expect(isCredentialStoreUnlocked()).toBe(false);
    expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).toBeNull();
    expect(await loadCredentials()).toEqual([]);

    // Re-seeding an encrypted envelope cannot be decrypted while locked
    localStorage.setItem(
      STORAGE_KEYS.CREDENTIALS,
      JSON.stringify({ v: 3, kdf: "PBKDF2-SHA256", salt: "AA==", iv: "AA==", ct: "AA==" }),
    );
    expect(await loadCredentials()).toEqual([]);
  });

  it("is idempotent when called repeatedly or when no credentials exist", async () => {
    localStorage.setItem(STORAGE_KEYS.CREDENTIALS, "encrypted-envelope");

    const first = await eraseCredentials();
    expect(first.success).toBe(true);
    expect(first.locationsRemoved).toBe(1);

    const second = await eraseCredentials();
    expect(second.success).toBe(true);
    expect(second.locationsRemoved).toBe(0);
    expect(second.failures).toEqual([]);
    expect(second.perLocation[STORAGE_KEYS.CREDENTIALS]).toMatchObject({
      hadData: false,
      removed: false,
    });
  });

  it("never logs sensitive credential values, salts, or envelopes to console", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    localStorage.setItem(
      STORAGE_KEYS.CREDENTIALS,
      JSON.stringify({ value: SECRET_VALUE, salt: SECRET_SALT }),
    );
    sessionStorage.setItem("stellarcred:credential-cache", SECRET_SALT);

    const result = await eraseCredentials();
    const serializedResult = JSON.stringify(result);

    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(serializedResult).not.toContain(SECRET_VALUE);
    expect(serializedResult).not.toContain(SECRET_SALT);
  });

  it("handles partial failure when sessionStorage removal throws without aborting localStorage removal", async () => {
    localStorage.setItem(STORAGE_KEYS.CREDENTIALS, "encrypted");
    sessionStorage.setItem("stellarcred:credential-cache", "cached");

    const proto = Object.getPrototypeOf(sessionStorage);
    const originalRemove = proto.removeItem;
    vi.spyOn(proto, "removeItem").mockImplementation(function (this: Storage, key: string) {
      if (key === "stellarcred:credential-cache") {
        throw new DOMException("SecurityError");
      }
      return originalRemove.call(this, key);
    });

    const result = await eraseCredentials();

    expect(result.success).toBe(false);
    expect(result.memoryLocked).toBe(true);
    expect(result.locationsRemoved).toBe(1);
    expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).toBeNull();
    expect(result.perLocation[STORAGE_KEYS.CREDENTIALS].removed).toBe(true);
    expect(result.perLocation["stellarcred:credential-cache"].removed).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].key).toBe("stellarcred:credential-cache");
  });

  it("handles localStorage removeItem failure while continuing remaining cleanup", async () => {
    localStorage.setItem(STORAGE_KEYS.CREDENTIALS, "encrypted");
    sessionStorage.setItem("stellarcred:credential-cache", "cached");

    const originalRemove = localStorage.removeItem;
    vi.spyOn(localStorage, "removeItem").mockImplementation((key: string) => {
      if (key === STORAGE_KEYS.CREDENTIALS) {
        throw new DOMException("Storage disabled");
      }
      return originalRemove.call(localStorage, key);
    });

    const result = await eraseCredentials();

    expect(result.success).toBe(false);
    expect(result.memoryLocked).toBe(true);
    expect(result.perLocation[STORAGE_KEYS.CREDENTIALS].removed).toBe(false);
    expect(result.perLocation["stellarcred:credential-cache"].removed).toBe(true);
    expect(sessionStorage.getItem("stellarcred:credential-cache")).toBeNull();
    expect(result.failures[0].error).toContain("Storage disabled");
  });

  it("detects when localStorage.removeItem fails silently and data remains", async () => {
    localStorage.setItem(STORAGE_KEYS.CREDENTIALS, "persistent-blob");

    const originalRemove = localStorage.removeItem;
    vi.spyOn(localStorage, "removeItem").mockImplementation((key: string) => {
      if (key === STORAGE_KEYS.CREDENTIALS) {
        return; // Simulate silent no-op removal failure
      }
      return originalRemove.call(localStorage, key);
    });

    const result = await eraseCredentials();

    expect(result.success).toBe(false);
    expect(result.locationsRemoved).toBe(0);
    expect(result.perLocation[STORAGE_KEYS.CREDENTIALS].removed).toBe(false);
    expect(result.failures[0].key).toBe(STORAGE_KEYS.CREDENTIALS);
  });

  it("reports failure truthfully when localStorage is unavailable", async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        return undefined;
      },
    });

    try {
      const result = await eraseCredentials();
      expect(result.success).toBe(false);
      expect(result.locationsRemoved).toBe(0);
      expect(result.memoryLocked).toBe(true);
      expect(result.message.toLowerCase()).toContain("unavailable");
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, "localStorage", originalDescriptor);
      }
    }
  });

  it("reports failure if locking in-memory store throws while still removing storage keys", async () => {
    localStorage.setItem(STORAGE_KEYS.CREDENTIALS, "encrypted");

    vi.resetModules();
    vi.doMock("@/lib/credential", () => ({
      lockCredentialStore: () => {
        throw new Error("lock failed");
      },
    }));

    try {
      const { eraseCredentials: eraseWithMockedLock } = await import("@/lib/credential-erasure");
      const result = await eraseWithMockedLock();

      expect(result.success).toBe(false);
      expect(result.memoryLocked).toBe(false);
      expect(localStorage.getItem(STORAGE_KEYS.CREDENTIALS)).toBeNull();
      expect(result.failures).toEqual([
        {
          key: "memory:encryption-key",
          storage: "memory",
          error: "lock failed",
        },
      ]);
    } finally {
      vi.doUnmock("@/lib/credential");
      vi.resetModules();
    }
  });
});

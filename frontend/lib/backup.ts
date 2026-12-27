"use client";

import type { Credential } from "./credential";
import { loadCredentials, saveCredential } from "./credential";
import { filterCredentialsForExport } from "./export-visibility";
import { currentDeploymentRef, deploymentMismatchMessage, type DeploymentRef } from "./deployment";
import {
  DecryptionError,
  PBKDF2_ITERATIONS,
  openWithPassphrase,
  sealWithPassphrase,
  type CredentialEnvelope,
  type CredentialKdf,
  type SealedPassphraseEnvelope,
} from "./credential-crypto";
import {
  MAX_IMPORT_FILE_SIZE_BYTES,
  validateImportPayload,
  validateJsonNestingDepth,
  deduplicateCredentials,
} from "./credential-import-bounds";

/** Minimum PBKDF2-HMAC-SHA256 iteration floor enforced on all vault backups (Issue #1043). */
export const MIN_BACKUP_PBKDF2_ITERATIONS = 100_000;

/** Upper bound on PBKDF2 iterations accepted during import to prevent browser DoS. */
export const MAX_BACKUP_PBKDF2_ITERATIONS = 5_000_000;

/** Minimum passphrase length for creating new encrypted credential vault backups. */
export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;

/** Format identifier stamped on encrypted credential vault backup envelopes. */
export const VAULT_BACKUP_FORMAT = "stellarcred-encrypted-vault" as const;

export type PassphraseStrength = "weak" | "fair" | "strong";

export interface PassphraseAssessment {
  valid: boolean;
  strength: PassphraseStrength;
  reason?: string;
}

/**
 * Credential backup file. New exports are version 3 envelopes of the
 * consolidated scheme (lib/credential-crypto.ts) encrypted with AES-256-GCM
 * using a passphrase-derived PBKDF2-SHA256 key (600,000 iterations >= 100,000);
 * imports still accept version 1 (legacy, 100k PBKDF2 iterations) and
 * version 2 backups that meet the >= 100,000 iteration floor.
 */
export interface EncryptedBackup extends SealedPassphraseEnvelope {
  /** Format tag identifying a StellarCred encrypted vault backup envelope. */
  format?: typeof VAULT_BACKUP_FORMAT;
  /** ISO-8601 timestamp when the backup was created (client clock). */
  exportedAt?: string;
  /** Number of credentials sealed inside the encrypted payload. */
  credentialCount?: number;
  /**
   * Deployment that created the backup (Issue #545). Recorded at export so
   * restoring onto a different network / contract set is caught here, at
   * import time, instead of failing confusingly at proof submission.
   */
  deployment?: DeploymentRef;
}

/** Backup envelopes written by older app versions — still importable. */
type LegacyBackupEnvelope = CredentialEnvelope & {
  version: 1 | 2;
  kdf?: CredentialKdf;
  deployment?: DeploymentRef;
};

export type BackupEnvelope = EncryptedBackup | LegacyBackupEnvelope;

/**
 * Evaluates passphrase validity and relative strength for local vault backups.
 */
export function assessBackupPassphrase(passphrase: string): PassphraseAssessment {
  if (!passphrase || passphrase.trim().length === 0) {
    return { valid: false, strength: "weak", reason: "Passphrase must not be empty" };
  }
  if (passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    return {
      valid: false,
      strength: "weak",
      reason: `Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters`,
    };
  }

  let classes = 0;
  if (/[a-z]/.test(passphrase)) classes++;
  if (/[A-Z]/.test(passphrase)) classes++;
  if (/[0-9]/.test(passphrase)) classes++;
  if (/[^a-zA-Z0-9]/.test(passphrase)) classes++;

  const strength: PassphraseStrength =
    passphrase.length >= 16 || (passphrase.length >= 12 && classes >= 3) ? "strong" : "fair";

  return { valid: true, strength };
}

/**
 * Validates the structural integrity and KDF security parameters of a backup
 * envelope before running PBKDF2 key derivation or AES-GCM decryption.
 */
export function assertValidBackupEnvelope(backup: unknown): asserts backup is BackupEnvelope {
  if (!backup || typeof backup !== "object" || Array.isArray(backup)) {
    throw new Error("Invalid backup envelope: expected a JSON object");
  }
  const env = backup as Record<string, unknown>;

  if (env.version !== 1 && env.version !== 2 && env.version !== 3) {
    throw new Error("Unsupported backup version");
  }

  if (env.kdf !== undefined && env.kdf !== "PBKDF2-SHA256") {
    throw new Error("Unsupported backup KDF: expected PBKDF2-SHA256");
  }

  if (typeof env.salt !== "string" || env.salt.length === 0) {
    throw new Error("Malformed backup envelope: missing salt");
  }
  if (typeof env.iv !== "string" || env.iv.length === 0) {
    throw new Error("Malformed backup envelope: missing IV");
  }
  if (typeof env.ciphertext !== "string" || env.ciphertext.length === 0) {
    throw new Error("Malformed backup envelope: missing ciphertext");
  }

  if (env.version === 2 || env.version === 3) {
    if (env.iterations !== undefined) {
      if (
        typeof env.iterations !== "number" ||
        !Number.isInteger(env.iterations) ||
        env.iterations < MIN_BACKUP_PBKDF2_ITERATIONS ||
        env.iterations > MAX_BACKUP_PBKDF2_ITERATIONS
      ) {
        throw new Error(
          `Invalid PBKDF2 iteration count: must be an integer between ${MIN_BACKUP_PBKDF2_ITERATIONS} and ${MAX_BACKUP_PBKDF2_ITERATIONS}`,
        );
      }
    }
  }
}

/**
 * Parses and validates raw JSON text as an encrypted vault backup envelope.
 * Enforces file-size and nesting-depth bounds without capping the base64url
 * ciphertext blob length to a single credential field size.
 */
export function parseEncryptedBackupJson(raw: string): BackupEnvelope {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Backup file is empty");
  }
  const byteSize = new TextEncoder().encode(raw).length;
  if (byteSize > MAX_IMPORT_FILE_SIZE_BYTES) {
    throw new Error(`Backup file exceeds maximum size of ${MAX_IMPORT_FILE_SIZE_BYTES} bytes`);
  }
  validateJsonNestingDepth(raw);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid backup file: malformed JSON");
  }
  assertValidBackupEnvelope(parsed);
  return parsed;
}

export async function createEncryptedBackup(passphrase: string): Promise<EncryptedBackup> {
  const assessment = assessBackupPassphrase(passphrase);
  if (!assessment.valid) {
    throw new Error(assessment.reason ?? "Invalid passphrase");
  }

  const credentials = await loadCredentials();
  const exportableCredentials = filterCredentialsForExport(credentials);
  const sealed = await sealWithPassphrase(JSON.stringify(exportableCredentials), passphrase);

  if (sealed.iterations < MIN_BACKUP_PBKDF2_ITERATIONS) {
    throw new Error(
      `PBKDF2 iteration count (${sealed.iterations}) is below the required minimum (${MIN_BACKUP_PBKDF2_ITERATIONS})`,
    );
  }

  return {
    ...sealed,
    format: VAULT_BACKUP_FORMAT,
    exportedAt: new Date().toISOString(),
    credentialCount: exportableCredentials.length,
    deployment: currentDeploymentRef(),
  };
}

export async function decryptBackup(
  backup: BackupEnvelope,
  passphrase: string,
): Promise<Credential[]> {
  assertValidBackupEnvelope(backup);

  if (!passphrase || passphrase.trim().length === 0) {
    throw new Error("Passphrase must not be empty");
  }

  // Cross-deployment guard (#545). The envelope's deployment is stored in
  // plaintext, so a backup from another network / contract set is rejected
  // before the expensive PBKDF2 derivation, and per-credential references
  // are checked after decryption in case the envelope field is absent.
  const envelopeMismatch = deploymentMismatchMessage(
    "deployment" in backup ? backup.deployment : undefined,
  );
  if (envelopeMismatch) throw new Error(envelopeMismatch);

  let plaintext: string;
  try {
    plaintext = await openWithPassphrase(backup, passphrase);
  } catch (err) {
    if (err instanceof DecryptionError) {
      throw new Error("Wrong passphrase or corrupted backup");
    }
    throw err;
  }

  const parsed = validateImportPayload(plaintext, undefined, { allowEmptyArray: true });

  if (!Array.isArray(parsed)) {
    throw new Error("Invalid backup contents");
  }

  // Validate each entry has required Credential fields
  for (const item of parsed) {
    if (
      !item ||
      typeof item !== "object" ||
      !("type" in item) ||
      !("value" in item) ||
      (item as { value: unknown }).value === undefined ||
      !("commitment" in item) ||
      !("issuerId" in item) ||
      !("sig" in item)
    ) {
      throw new Error("Invalid backup contents: malformed credential entry");
    }
    // Credentials restored via v1/legacy envelopes carry no envelope
    // deployment, so enforce the same-origin rule per credential too (#545).
    const mismatch = deploymentMismatchMessage((item as { deployment?: DeploymentRef }).deployment);
    if (mismatch) throw new Error(mismatch);
  }

  return deduplicateCredentials(parsed as Credential[]);
}

export async function mergeCredentials(imported: Credential[]): Promise<Credential[]> {
  const current = await loadCredentials();

  // Validate the whole batch before persisting anything so a rejected import
  // cannot leave a partially merged credential store behind (#977).
  for (const cred of imported) {
    // Defense in depth: callers other than decryptBackup must not be able to
    // merge a foreign-deployment credential past the import-time guard (#545).
    const mismatch = deploymentMismatchMessage(cred.deployment);
    if (mismatch) throw new Error(mismatch);
  }

  let merged = current;
  for (const cred of imported) {
    merged = await saveCredential(cred);
  }

  return merged;
}

/**
 * End-to-end encrypted vault restore helper: validates and parses the backup
 * JSON (or envelope), decrypts with the passphrase, and atomically merges
 * verified credentials into local storage.
 */
export async function restoreEncryptedBackup(
  rawOrEnvelope: string | BackupEnvelope,
  passphrase: string,
): Promise<{ restoredCount: number; credentials: Credential[] }> {
  const envelope =
    typeof rawOrEnvelope === "string" ? parseEncryptedBackupJson(rawOrEnvelope) : rawOrEnvelope;
  const imported = await decryptBackup(envelope, passphrase);
  const credentials = await mergeCredentials(imported);
  return {
    restoredCount: imported.length,
    credentials,
  };
}

export function downloadBackup(
  backup: EncryptedBackup,
  filename = `stellarcred-vault-${new Date().toISOString().slice(0, 10)}.json`,
) {
  const blob = new Blob([JSON.stringify(backup, null, 2)], {
    type: "application/json",
  });

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");

  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);

  setTimeout(() => URL.revokeObjectURL(url), 100);
}

/** Current PBKDF2 iteration cost applied to newly sealed vault backups. */
export const VAULT_PBKDF2_ITERATIONS = PBKDF2_ITERATIONS;

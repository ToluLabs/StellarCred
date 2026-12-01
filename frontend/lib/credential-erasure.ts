"use client";

/**
 * Credential erasure — explicit, user-triggered removal of locally persisted
 * credential values and salts (Issue #973).
 *
 * Scope
 * -----
 * Removes ONLY local credential material:
 * - persistent encrypted credentials & salts (`STORAGE_KEYS.CREDENTIALS`)
 * - transient credential cache in `sessionStorage` (`stellarcred:credential-cache`)
 * - the in-memory encryption key via `lockCredentialStore()`
 *
 * Deliberately leaves wallet connection (`stellarcred:wallet-id`,
 * `stellarcred:wallet-session`), theme, onboarding state, export visibility,
 * proof cache, proof timelines, portfolio metadata, and unrelated browser
 * storage untouched. Never logs credential values, salts, or envelopes.
 */

import { lockCredentialStore } from "./credential";
import { isStorageAvailable } from "./safe-storage";
import { CREDENTIAL_STORAGE_KEYS, TRANSIENT_CREDENTIAL_SESSION_KEYS } from "./storage-keys";

export type StorageArea = "localStorage" | "sessionStorage";

export interface LocationErasureStatus {
  storage: StorageArea;
  label: string;
  hadData: boolean;
  removed: boolean;
  error?: string;
}

export interface EraseFailure {
  key: string;
  storage: StorageArea | "memory";
  error: string;
}

export interface EraseResult {
  success: boolean;
  locationsRemoved: number;
  memoryLocked: boolean;
  perLocation: Record<string, LocationErasureStatus>;
  failures: EraseFailure[];
  message: string;
}

interface ErasureTarget {
  key: string;
  storage: StorageArea;
  label: string;
}

const CREDENTIAL_TARGETS: readonly ErasureTarget[] = [
  ...CREDENTIAL_STORAGE_KEYS.map((key) => ({
    key,
    storage: "localStorage" as const,
    label: "Encrypted credential store",
  })),
  ...TRANSIENT_CREDENTIAL_SESSION_KEYS.map((key) => ({
    key,
    storage: "sessionStorage" as const,
    label: "Transient credential cache",
  })),
];

function safeErrorMessage(err: unknown): string {
  if (err instanceof DOMException) {
    return err.message || err.name || "Storage error";
  }
  if (err instanceof Error) {
    return err.message || err.name || "Unknown error";
  }
  return "Unknown storage error";
}

function getStorageArea(area: StorageArea): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return area === "localStorage"
      ? (globalThis.localStorage ?? null)
      : (globalThis.sessionStorage ?? null);
  } catch {
    return null;
  }
}

function eraseSingleTarget(
  target: ErasureTarget,
  perLocation: Record<string, LocationErasureStatus>,
  failures: EraseFailure[],
): void {
  const storageObj = getStorageArea(target.storage);
  if (!storageObj) {
    if (target.storage === "localStorage") {
      const error = "Browser localStorage is unavailable.";
      perLocation[target.key] = {
        storage: target.storage,
        label: target.label,
        hadData: false,
        removed: false,
        error,
      };
      failures.push({ key: target.key, storage: target.storage, error });
    } else {
      perLocation[target.key] = {
        storage: target.storage,
        label: target.label,
        hadData: false,
        removed: false,
      };
    }
    return;
  }

  try {
    const hadData = storageObj.getItem(target.key) !== null;
    storageObj.removeItem(target.key);
    const stillPresent = storageObj.getItem(target.key) !== null;

    if (stillPresent) {
      const error = `Unable to remove ${target.key} from ${target.storage}.`;
      perLocation[target.key] = {
        storage: target.storage,
        label: target.label,
        hadData,
        removed: false,
        error,
      };
      failures.push({ key: target.key, storage: target.storage, error });
      return;
    }

    perLocation[target.key] = {
      storage: target.storage,
      label: target.label,
      hadData,
      removed: hadData,
    };
  } catch (err) {
    const error = safeErrorMessage(err);
    perLocation[target.key] = {
      storage: target.storage,
      label: target.label,
      hadData: false,
      removed: false,
      error,
    };
    failures.push({ key: target.key, storage: target.storage, error });
  }
}

/**
 * Explicitly erase all locally stored credential values and salts, clear any
 * transient credential cache, and lock the in-memory credential encryption key.
 *
 * Safe to invoke repeatedly (idempotent) and continues across partial failures
 * without touching wallet connection, preferences, or unrelated browser data.
 */
export async function eraseCredentials(): Promise<EraseResult> {
  const perLocation: Record<string, LocationErasureStatus> = {};
  const failures: EraseFailure[] = [];

  const localAvailable = isStorageAvailable();
  if (!localAvailable) {
    const unavailableError = "Browser localStorage is unavailable.";
    for (const target of CREDENTIAL_TARGETS) {
      if (target.storage === "localStorage") {
        perLocation[target.key] = {
          storage: target.storage,
          label: target.label,
          hadData: false,
          removed: false,
          error: unavailableError,
        };
        failures.push({
          key: target.key,
          storage: target.storage,
          error: unavailableError,
        });
      } else {
        eraseSingleTarget(target, perLocation, failures);
      }
    }
  } else {
    for (const target of CREDENTIAL_TARGETS) {
      eraseSingleTarget(target, perLocation, failures);
    }
  }

  let memoryLocked = false;
  try {
    lockCredentialStore();
    memoryLocked = true;
  } catch (err) {
    failures.push({
      key: "memory:encryption-key",
      storage: "memory",
      error: safeErrorMessage(err),
    });
  }

  const locationsRemoved = Object.values(perLocation).filter((status) => status.removed).length;

  const success = failures.length === 0;
  let message: string;

  if (success) {
    message =
      locationsRemoved > 0
        ? `Removed locally stored credential data from ${locationsRemoved} storage location(s).`
        : "No locally stored credential data was present to remove.";
  } else if (!localAvailable) {
    message = "Browser storage is unavailable. Locally stored credentials may still be present.";
  } else if (failures.length === 1) {
    message = `Credential erasure partially failed: ${failures[0].error}`;
  } else {
    message = `Credential erasure encountered ${failures.length} storage issue(s).`;
  }

  return {
    success,
    locationsRemoved,
    memoryLocked,
    perLocation,
    failures,
    message,
  };
}

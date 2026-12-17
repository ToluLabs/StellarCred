"use client";

import { useState, useRef, type ChangeEvent } from "react";
import { IconDownload, IconLock, IconShieldCheck, IconUpload } from "@tabler/icons-react";
import { Modal } from "@/components/Modal";
import {
  MIN_BACKUP_PASSPHRASE_LENGTH,
  VAULT_PBKDF2_ITERATIONS,
  assessBackupPassphrase,
  createEncryptedBackup,
  downloadBackup,
  restoreEncryptedBackup,
} from "@/lib/backup";

export interface EncryptedBackupModalProps {
  initialTab?: "export" | "restore";
  hasCredentials: boolean;
  onClose: () => void;
  onRestored?: () => void;
}

export function EncryptedBackupModal({
  initialTab = "export",
  hasCredentials,
  onClose,
  onRestored,
}: EncryptedBackupModalProps) {
  const [activeTab, setActiveTab] = useState<"export" | "restore">(initialTab);

  // Export state
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [exportError, setExportError] = useState("");
  const [exportSuccess, setExportSuccess] = useState("");
  const [exportBusy, setExportBusy] = useState(false);

  // Restore state
  const [restoreJson, setRestoreJson] = useState("");
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [restoreError, setRestoreError] = useState("");
  const [restoreSuccess, setRestoreSuccess] = useState("");
  const [restoreBusy, setRestoreBusy] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const assessment = assessBackupPassphrase(passphrase);

  async function handleExport() {
    setExportError("");
    setExportSuccess("");

    if (!assessment.valid) {
      setExportError(assessment.reason ?? "Enter a valid passphrase");
      return;
    }
    if (passphrase !== confirmPassphrase) {
      setExportError("Passphrases do not match");
      return;
    }

    setExportBusy(true);
    try {
      const backup = await createEncryptedBackup(passphrase);
      downloadBackup(backup);
      setExportSuccess(
        `Encrypted vault downloaded (${backup.credentialCount ?? 0} credential(s) sealed with AES-256-GCM).`,
      );
      setPassphrase("");
      setConfirmPassphrase("");
    } catch (err) {
      setExportError((err as Error).message || "Failed to encrypt credential vault");
    } finally {
      setExportBusy(false);
    }
  }

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setRestoreError("");
    setRestoreSuccess("");
    try {
      const text = await file.text();
      setRestoreJson(text);
    } catch {
      setRestoreError("Could not read selected backup file");
    }
  }

  async function handleRestore() {
    setRestoreError("");
    setRestoreSuccess("");

    if (!restoreJson.trim()) {
      setRestoreError("Paste or upload an encrypted vault backup JSON file");
      return;
    }
    if (!restorePassphrase.trim()) {
      setRestoreError("Enter the passphrase used to encrypt this backup");
      return;
    }

    setRestoreBusy(true);
    try {
      const { restoredCount } = await restoreEncryptedBackup(restoreJson, restorePassphrase);
      setRestoreSuccess(`Restored ${restoredCount} credential(s) into local storage.`);
      setRestorePassphrase("");
      setRestoreJson("");
      onRestored?.();
    } catch (err) {
      setRestoreError((err as Error).message || "Failed to decrypt or restore backup");
    } finally {
      setRestoreBusy(false);
    }
  }

  return (
    <Modal
      id="encrypted-vault-backup"
      title="Encrypted Credential Vault"
      onClose={onClose}
      maxWidth="480px"
    >
      <div className="stack" style={{ gap: "0.85rem" }}>
        <div
          className="row"
          role="tablist"
          aria-label="Encrypted vault actions"
          style={{ gap: "0.5rem" }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "export"}
            className={`btn btn-sm ${activeTab === "export" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setActiveTab("export")}
          >
            <IconDownload size={14} aria-hidden="true" />
            Export vault
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "restore"}
            className={`btn btn-sm ${activeTab === "restore" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setActiveTab("restore")}
          >
            <IconUpload size={14} aria-hidden="true" />
            Restore vault
          </button>
        </div>

        <p
          className="faint"
          style={{
            fontSize: "0.75rem",
            lineHeight: 1.5,
            margin: 0,
            display: "flex",
            alignItems: "center",
            gap: "0.4rem",
          }}
        >
          <IconShieldCheck size={14} color="var(--accent)" aria-hidden="true" />
          Client-side AES-256-GCM · PBKDF2-SHA256 ({VAULT_PBKDF2_ITERATIONS.toLocaleString()}{" "}
          iterations)
        </p>

        {activeTab === "export" ? (
          <div className="stack" style={{ gap: "0.75rem" }}>
            <label className="stack" style={{ gap: "0.3rem", fontSize: "0.8125rem" }}>
              <span>Vault passphrase (min {MIN_BACKUP_PASSPHRASE_LENGTH} characters)</span>
              <input
                type="password"
                autoComplete="new-password"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                placeholder="Enter a strong passphrase"
              />
            </label>

            {passphrase.length > 0 && (
              <div className="faint" style={{ fontSize: "0.75rem" }}>
                Strength: <strong>{assessment.strength}</strong>
              </div>
            )}

            <label className="stack" style={{ gap: "0.3rem", fontSize: "0.8125rem" }}>
              <span>Confirm passphrase</span>
              <input
                type="password"
                autoComplete="new-password"
                value={confirmPassphrase}
                onChange={(e) => setConfirmPassphrase(e.target.value)}
                placeholder="Re-enter passphrase"
              />
            </label>

            {exportError && (
              <p role="alert" style={{ color: "var(--danger)", fontSize: "0.8125rem", margin: 0 }}>
                {exportError}
              </p>
            )}

            {exportSuccess && (
              <p role="status" style={{ color: "var(--accent)", fontSize: "0.8125rem", margin: 0 }}>
                {exportSuccess}
              </p>
            )}

            <div className="row" style={{ gap: "0.6rem", justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
                Close
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleExport}
                disabled={exportBusy || !hasCredentials}
              >
                <IconLock size={14} aria-hidden="true" />
                {exportBusy ? "Encrypting..." : "Download encrypted vault"}
              </button>
            </div>
          </div>
        ) : (
          <div className="stack" style={{ gap: "0.75rem" }}>
            <div className="row" style={{ gap: "0.5rem", alignItems: "center" }}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleFileSelect}
                aria-label="Upload encrypted backup file"
                style={{ fontSize: "0.8125rem" }}
              />
            </div>

            <label className="stack" style={{ gap: "0.3rem", fontSize: "0.8125rem" }}>
              <span>Or paste encrypted vault JSON</span>
              <textarea
                rows={4}
                value={restoreJson}
                onChange={(e) => setRestoreJson(e.target.value)}
                placeholder='{"version":3,"kdf":"PBKDF2-SHA256","iterations":600000,...}'
              />
            </label>

            <label className="stack" style={{ gap: "0.3rem", fontSize: "0.8125rem" }}>
              <span>Vault passphrase</span>
              <input
                type="password"
                autoComplete="current-password"
                value={restorePassphrase}
                onChange={(e) => setRestorePassphrase(e.target.value)}
                placeholder="Enter backup passphrase"
              />
            </label>

            {restoreError && (
              <p role="alert" style={{ color: "var(--danger)", fontSize: "0.8125rem", margin: 0 }}>
                {restoreError}
              </p>
            )}

            {restoreSuccess && (
              <p role="status" style={{ color: "var(--accent)", fontSize: "0.8125rem", margin: 0 }}>
                {restoreSuccess}
              </p>
            )}

            <div className="row" style={{ gap: "0.6rem", justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
                Close
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={handleRestore}
                disabled={restoreBusy}
              >
                <IconUpload size={14} aria-hidden="true" />
                {restoreBusy ? "Decrypting..." : "Decrypt & restore"}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

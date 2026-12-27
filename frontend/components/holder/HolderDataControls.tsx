"use client";

/**
 * HolderDataControls — the holder page's local credential data controls:
 * import, encrypted backup export, scoped export and guardian recovery.
 *
 * Extracted from HolderPageClient to keep the page shell under its line cap
 * (.github/scripts/check-page-client-size.mjs, issue #441).
 */

import Link from "next/link";
import { IconDownload, IconFileExport, IconPlus } from "@tabler/icons-react";
import { ExportVisibilitySettings } from "@/components/ExportVisibilitySettings";
import { ImportPanel } from "@/components/holder/ImportPanel";
import { EncryptedBackupControl } from "@/components/holder/EncryptedBackupControl";
import { GuardianRecoveryControl } from "@/components/holder/GuardianRecoveryControl";
import type { Credential } from "@/lib/credential";

export interface HolderDataControlsProps {
  /** Number of credentials currently stored, used to enable backup export. */
  credentialCount: number;
  importing: boolean;
  onStartImport: () => void;
  onCancelImport: () => void;
  onImport: (credential: Credential) => void;
  onExportBackup: () => void;
  onExportData: () => void;
  onRestored: () => void;
}

export function HolderDataControls({
  credentialCount,
  importing,
  onStartImport,
  onCancelImport,
  onImport,
  onExportBackup,
  onExportData,
  onRestored,
}: HolderDataControlsProps) {
  if (importing) {
    return <ImportPanel onImport={onImport} onCancel={onCancelImport} />;
  }

  return (
    <div className="stack" style={{ gap: "0.55rem" }}>
      <div className="row" style={{ gap: "0.6rem", flexWrap: "wrap" }}>
        <button className="btn btn-ghost btn-sm" onClick={onStartImport}>
          <IconPlus size={14} />
          Import credential JSON
        </button>
        <button
          className="btn btn-ghost btn-sm"
          onClick={onExportBackup}
          disabled={credentialCount === 0}
          title={
            credentialCount === 0
              ? "No credentials to back up yet"
              : "Download a JSON backup of all credentials"
          }
        >
          <IconDownload size={14} />
          Export backup
        </button>
        <button
          className="btn btn-ghost btn-sm"
          onClick={onExportData}
          id="btn-export-data-action"
          title="Request scoped exports with secure expiring download links"
        >
          <IconFileExport size={14} />
          Export data
        </button>
        <EncryptedBackupControl hasCredentials={credentialCount > 0} onRestored={onRestored} />
        <GuardianRecoveryControl hasCredentials={credentialCount > 0} onRestored={onRestored} />
      </div>
      <p
        className="faint"
        style={{ fontSize: "0.75rem", maxWidth: 560, lineHeight: 1.6, margin: 0 }}
      >
        Credentials live only in this browser (localStorage) — export a backup before clearing site
        data or switching devices, and restore it here with “Import credential JSON”.{" "}
        <Link href="/docs#storage" style={{ color: "var(--accent)", textDecoration: "underline" }}>
          Where your credentials live
        </Link>
      </p>
      <ExportVisibilitySettings />
    </div>
  );
}

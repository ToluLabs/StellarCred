"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { IconLock } from "@tabler/icons-react";

const EncryptedBackupModal = dynamic(
  () => import("./EncryptedBackupModal").then((m) => m.EncryptedBackupModal),
  { ssr: false },
);

export function EncryptedBackupControl({
  hasCredentials,
  onRestored,
}: {
  hasCredentials: boolean;
  onRestored?: () => void;
}) {
  const [openTab, setOpenTab] = useState<"export" | "restore" | null>(null);

  return (
    <>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => setOpenTab(hasCredentials ? "export" : "restore")}
        title="Export or restore a passphrase-encrypted AES-256-GCM credential vault backup"
      >
        <IconLock size={14} aria-hidden="true" />
        Encrypted vault
      </button>
      {openTab && (
        <EncryptedBackupModal
          initialTab={openTab}
          hasCredentials={hasCredentials}
          onClose={() => setOpenTab(null)}
          onRestored={onRestored}
        />
      )}
    </>
  );
}

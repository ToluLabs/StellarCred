"use client";

/**
 * CredentialErasurePanel — holder-controlled removal of locally persisted
 * credential values and salts (Issue #973).
 *
 * - Explicit & discoverable: triggers an alertdialog confirmation before erasing.
 * - Independent of wallet disconnect: available whether or not a wallet is
 *   connected, and never disconnects the active wallet.
 * - Accessible: focus-trapped alertdialog (Tab/Shift+Tab, Escape to cancel,
 *   initial focus on Cancel/Done, focus restored to trigger on close) with a
 *   polite live region for completion/error feedback.
 * - Safe: never renders or logs sensitive credential values or salts.
 */

import { useRef, useState } from "react";
import { IconAlertTriangle, IconCheck, IconTrash } from "@tabler/icons-react";
import { useToast } from "@/components/Toast";
import { eraseCredentials, type EraseResult } from "@/lib/credential-erasure";
import { useFocusTrap } from "@/lib/hooks/useFocusTrap";

export interface CredentialErasurePanelProps {
  /** Optional callback invoked after a successful erasure (e.g., to reload store state). */
  onErased?: (result: EraseResult) => void;
}

export function CredentialErasurePanel({ onErased }: CredentialErasurePanelProps) {
  const toast = useToast();

  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<EraseResult | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  function closeModal() {
    if (busy) return;
    setOpen(false);
  }

  useFocusTrap(dialogRef, {
    onEscape: closeModal,
    initialFocusRef: cancelRef,
    active: open,
  });

  function openModal() {
    setResult(null);
    setOpen(true);
  }

  async function handleErase() {
    setBusy(true);
    setResult(null);
    try {
      const res = await eraseCredentials();
      setResult(res);
      if (res.success) {
        toast.success(res.message);
        onErased?.(res);
      } else {
        toast.error(res.message);
      }
    } catch {
      const fallback: EraseResult = {
        success: false,
        locationsRemoved: 0,
        memoryLocked: false,
        perLocation: {},
        failures: [
          {
            key: "eraseCredentials",
            storage: "localStorage",
            error: "Unexpected error during credential erasure.",
          },
        ],
        message: "Failed to erase locally stored credentials.",
      };
      setResult(fallback);
      toast.error(fallback.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={openModal}
        id="btn-erase-credentials-action"
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "0.4rem",
        }}
      >
        <IconTrash size={14} aria-hidden="true" />
        Erase locally stored credentials
      </button>

      {open && (
        <div
          className="modal-backdrop"
          role="presentation"
          onClick={closeModal}
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(0,0,0,0.65)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1100,
          }}
        >
          <div
            ref={dialogRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="erase-modal-title"
            aria-describedby="erase-modal-desc"
            onClick={(e) => e.stopPropagation()}
            tabIndex={-1}
            style={{
              background: "#18181b",
              border: "1px solid #27272a",
              borderRadius: "12px",
              padding: "1.5rem",
              maxWidth: "440px",
              width: "90%",
              maxHeight: "85vh",
              overflowY: "auto",
            }}
          >
            <div
              style={{
                display: "flex",
                gap: "0.75rem",
                alignItems: "flex-start",
                marginBottom: "1rem",
              }}
            >
              <IconAlertTriangle
                size={24}
                aria-hidden="true"
                style={{ color: "var(--danger)", flexShrink: 0 }}
              />
              <div>
                <h2
                  id="erase-modal-title"
                  style={{ marginTop: 0, fontSize: "1.1rem", marginBottom: "0.5rem" }}
                >
                  Erase locally stored credentials?
                </h2>
                <p
                  id="erase-modal-desc"
                  style={{
                    fontSize: "0.875rem",
                    color: "var(--faint)",
                    lineHeight: 1.6,
                    margin: 0,
                  }}
                >
                  This permanently removes encrypted credential values and salts from this
                  browser&apos;s storage and locks your local credential store. Disconnecting your
                  wallet does not erase credentials, and erasing credentials will keep your wallet
                  connected and your preferences intact.
                </p>
              </div>
            </div>

            <div
              id="erase-result"
              role="status"
              aria-live="polite"
              style={{
                fontSize: "0.85rem",
                color: "var(--faint)",
                marginBottom: result ? "1rem" : 0,
              }}
            >
              {result !== null && (
                <div
                  style={{
                    background: result.success ? "rgba(62,207,142,0.08)" : "rgba(239,68,68,0.08)",
                    border: `1px solid ${
                      result.success ? "rgba(62,207,142,0.3)" : "rgba(239,68,68,0.3)"
                    }`,
                    borderRadius: "8px",
                    padding: "0.75rem",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                    {result.success ? (
                      <IconCheck
                        size={16}
                        aria-hidden="true"
                        style={{ color: "var(--accent)", flexShrink: 0 }}
                      />
                    ) : (
                      <IconAlertTriangle
                        size={16}
                        aria-hidden="true"
                        style={{ color: "var(--danger)", flexShrink: 0 }}
                      />
                    )}
                    <span>{result.message}</span>
                  </div>
                </div>
              )}
            </div>

            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                gap: "0.75rem",
                marginTop: "1.25rem",
              }}
            >
              <button
                ref={cancelRef}
                type="button"
                className="btn btn-secondary"
                onClick={closeModal}
                disabled={busy}
              >
                {result?.success ? "Done" : "Cancel"}
              </button>
              {!result?.success && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={handleErase}
                  disabled={busy}
                >
                  {busy ? "Erasing..." : "Erase credentials"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

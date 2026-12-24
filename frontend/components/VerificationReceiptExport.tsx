"use client";

import { useCallback, useState } from "react";
import { IconDownload, IconShieldCheck } from "@tabler/icons-react";
import {
  createSignedVerificationReceipt,
  serializeVerificationReceiptJsonLd,
  verifyVerificationReceipt,
  type VerificationReceiptInput,
  type VerificationReceiptJsonLd,
} from "@/lib/verification-receipt";
import {
  buildReceiptFilename,
  renderVerificationReceiptPdf,
  triggerReceiptDownload,
} from "@/lib/verification-receipt-pdf";

export interface VerificationReceiptExportProps {
  receiptInput: VerificationReceiptInput;
  compact?: boolean;
}

export function VerificationReceiptExport({
  receiptInput,
  compact = false,
}: VerificationReceiptExportProps) {
  const [busyFormat, setBusyFormat] = useState<"jsonld" | "pdf" | null>(null);
  const [cachedReceipt, setCachedReceipt] = useState<VerificationReceiptJsonLd | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const ensureSignedReceipt = useCallback(async () => {
    if (
      cachedReceipt &&
      cachedReceipt.transactionHash === receiptInput.transactionHash.trim()
    ) {
      return cachedReceipt;
    }
    const signed = await createSignedVerificationReceipt(receiptInput);
    const verified = await verifyVerificationReceipt(signed);
    if (!verified.valid) {
      throw new Error(verified.reason ?? "Receipt signature self-check failed");
    }
    setCachedReceipt(signed);
    setFingerprint(verified.keyFingerprint ?? null);
    return signed;
  }, [cachedReceipt, receiptInput]);

  const handleDownload = useCallback(
    async (format: "jsonld" | "pdf") => {
      setBusyFormat(format);
      setErrorMsg(null);
      try {
        const signed = await ensureSignedReceipt();
        const filename = buildReceiptFilename(signed, format);
        if (format === "jsonld") {
          triggerReceiptDownload(
            serializeVerificationReceiptJsonLd(signed),
            filename,
            "application/ld+json;charset=utf-8",
          );
        } else {
          triggerReceiptDownload(renderVerificationReceiptPdf(signed), filename, "application/pdf");
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : "Failed to export verification receipt");
      } finally {
        setBusyFormat(null);
      }
    },
    [ensureSignedReceipt],
  );

  return (
    <div style={{ marginTop: compact ? "0.75rem" : "1rem" }}>
      <div className="row" style={{ gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busyFormat !== null}
          onClick={() => void handleDownload("pdf")}
        >
          <IconDownload size={13} aria-hidden="true" />
          {busyFormat === "pdf" ? "Signing PDF…" : "Download PDF receipt"}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busyFormat !== null}
          onClick={() => void handleDownload("jsonld")}
        >
          <IconDownload size={13} aria-hidden="true" />
          {busyFormat === "jsonld" ? "Signing JSON-LD…" : "Download JSON-LD"}
        </button>
        {fingerprint && (
          <span className="row mono faint" style={{ gap: "0.25rem", fontSize: "0.72rem" }}>
            <IconShieldCheck size={13} color="var(--accent)" aria-hidden="true" />
            sig:{fingerprint}
          </span>
        )}
      </div>
      {errorMsg && (
        <p style={{ marginTop: "0.4rem", fontSize: "0.75rem", color: "var(--danger)" }}>
          {errorMsg}
        </p>
      )}
    </div>
  );
}

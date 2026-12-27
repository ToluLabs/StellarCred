"use client";

import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { IconX, IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import { formatDate, formatDateTime, getLocaleString } from "@/lib/i18n";
import { type Locale } from "@/i18n.config";
import CopyButton from "./CopyButton";
import { useFocusTrap } from "@/lib/hooks/useFocusTrap";
import { sanitizeClaimParams, sanitizeCredentialText } from "@/lib/security/credential-sanitizer";

function parseTtlSecs(expiry: string): number {
  const match = expiry.match(/(\d+)/);
  return (match ? parseInt(match[1]) : 30) * 86_400;
}

interface CredentialDetailModalProps {
  credential: {
    type: string;
    title: string;
    claim: string;
    issuer: string;
    issuerId: string;
    commitment: string;
    issuedAt: number;
    expiry: string;
    claimParams?: object;
  };
  onClose: () => void;
  /**
   * Optional: invoked with the full credential when the user asks to move it
   * to another device (passphrase-encrypted transfer QR). The caller owns
   * the full credential object; the modal only shows a summary.
   */
  onTransfer?: (credential: unknown) => void;
}

export default function CredentialDetailModal({
  credential: c,
  onClose,
  onTransfer,
}: CredentialDetailModalProps) {
  const [showRaw, setShowRaw] = useState(false);
  const modalRef = useRef<HTMLDivElement>(null);
  const locale = useLocale() as Locale;
  const t = useTranslations();

  useFocusTrap(modalRef, { onEscape: onClose });

  const ttlSecs = parseTtlSecs(c.expiry);
  const expiryDate = c.issuedAt + ttlSecs;
  const localeStr = getLocaleString(locale);

  const safeTitle = sanitizeCredentialText(c.title);
  const safeClaim = sanitizeCredentialText(c.claim);
  const safeIssuer = sanitizeCredentialText(c.issuer);
  const safeIssuerId = sanitizeCredentialText(c.issuerId);
  const safeCommitment = sanitizeCredentialText(c.commitment);
  const safeExpiry = sanitizeCredentialText(c.expiry, { maxLength: 64 });
  const safeType = sanitizeCredentialText(c.type, { maxLength: 64 });
  const safeClaimParams = c.claimParams ? sanitizeClaimParams(c.claimParams) : undefined;

  const rawJson = JSON.stringify(
    {
      type: safeType,
      title: safeTitle,
      claim: safeClaim,
      issuer: safeIssuer,
      issuerId: safeIssuerId,
      commitment: safeCommitment,
      issuedAt: c.issuedAt,
      expiry: safeExpiry,
      ...(safeClaimParams && Object.keys(safeClaimParams).length > 0
        ? { claimParams: safeClaimParams }
        : {}),
    },
    null,
    2,
  );

  const fields: Array<{ label: string; value: string }> = [
    { label: t("credential.type"), value: safeTitle },
    { label: t("credential.issuer"), value: safeIssuer },
    { label: t("credential.issuerId"), value: safeIssuerId },
    { label: t("credential.commitment"), value: safeCommitment },
    { label: t("credential.issued"), value: formatDateTime(c.issuedAt, localeStr) },
    {
      label: t("credential.expiry"),
      value: `${formatDate(expiryDate, localeStr)} (${safeExpiry})`,
    },
    { label: t("credential.claim"), value: safeClaim },
  ];

  if (safeClaimParams) {
    for (const [key, val] of Object.entries(safeClaimParams)) {
      fields.push({
        label: key,
        value: val,
      });
    }
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "1rem",
      }}
    >
      <div
        style={{
          position: "fixed",
          inset: 0,
          background: "rgba(0,0,0,0.6)",
          backdropFilter: "blur(6px)",
        }}
        aria-hidden="true"
        onClick={onClose}
      />

      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="credential-detail-title"
        tabIndex={-1}
        className="card"
        style={{
          position: "relative",
          zIndex: 1,
          width: "100%",
          maxWidth: 520,
          maxHeight: "90vh",
          overflowY: "auto",
          padding: "1.75rem",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="between" style={{ marginBottom: "1.25rem" }}>
          <h2
            id="credential-detail-title"
            className="eyebrow"
            style={{ margin: 0, fontSize: "inherit", fontWeight: "inherit" }}
          >
            {t("credential.details")}
          </h2>
          <button
            className="btn btn-ghost btn-sm"
            onClick={onClose}
            aria-label={t("common.close")}
            style={{ padding: "0.3rem 0.4rem", color: "var(--faint)" }}
          >
            <IconX size={16} aria-hidden="true" />
          </button>
        </div>

        <dl
          style={{
            margin: 0,
            background: "rgba(255,255,255,0.025)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius)",
            overflow: "hidden",
          }}
        >
          {fields.map((f, i) => (
            <div
              key={f.label}
              style={{
                display: "flex",
                alignItems: "flex-start",
                justifyContent: "space-between",
                padding: "0.65rem 0.9rem",
                borderTop: i === 0 ? "none" : "1px solid var(--border)",
                gap: "1rem",
              }}
            >
              <dt style={{ fontSize: "0.8rem", color: "var(--muted)", flexShrink: 0 }}>
                {f.label}
              </dt>
              <dd
                className="mono"
                style={{
                  margin: 0,
                  fontSize: "0.8rem",
                  color: "var(--text)",
                  textAlign: "right",
                  wordBreak: "break-all",
                  lineHeight: 1.5,
                }}
              >
                {f.value}
              </dd>
            </div>
          ))}
        </dl>

        <div style={{ marginTop: "1.25rem" }}>
          {onTransfer && (
            <button
              className="btn btn-secondary btn-sm"
              style={{ width: "100%", marginBottom: "0.75rem", justifyContent: "center" }}
              onClick={() => onTransfer(c)}
            >
              {t("credential.transfer")}
            </button>
          )}
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setShowRaw((v) => !v)}
            aria-expanded={showRaw}
            aria-controls="credential-raw-json-viewer"
            style={{
              fontSize: "0.72rem",
              padding: "0.2rem 0.5rem",
              color: "var(--faint)",
              display: "inline-flex",
              alignItems: "center",
              gap: "0.3rem",
            }}
          >
            {showRaw ? (
              <IconChevronDown size={12} aria-hidden="true" />
            ) : (
              <IconChevronRight size={12} aria-hidden="true" />
            )}
            {showRaw ? t("common.hide") : t("common.show")} {t("credential.rawJson")}
          </button>
          {showRaw && (
            <div
              id="credential-raw-json-viewer"
              style={{ position: "relative", marginTop: "0.5rem" }}
            >
              <pre
                className="mono"
                style={{
                  fontSize: "0.68rem",
                  color: "var(--faint)",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-all",
                  lineHeight: 1.5,
                  maxHeight: 240,
                  overflowY: "auto",
                  background: "rgba(0,0,0,0.2)",
                  padding: "0.6rem 2.2rem 0.6rem 0.6rem",
                  borderRadius: "calc(var(--radius) - 2px)",
                  margin: 0,
                }}
              >
                {rawJson}
              </pre>
              <div style={{ position: "absolute", top: "0.4rem", right: "0.4rem" }}>
                <CopyButton value={rawJson} />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

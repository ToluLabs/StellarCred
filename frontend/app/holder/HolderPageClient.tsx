"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
 feat/dry-run-proof-fee-estimator
import { IconArrowRight, IconAlertTriangle, IconCertificate, IconDownload, IconFileExport, IconPlus } from "@tabler/icons-react";

import { IconDownload, IconFileExport, IconPlus } from "@tabler/icons-react";
 main

import { WalletButton } from "@/components/WalletButton";
import { WalletOnboarding } from "@/components/WalletOnboarding";
import { LedgerGuide } from "@/components/LedgerGuide";
import { OnboardingNudge } from "@/components/OnboardingNudge";
import { ConfigBanner } from "@/components/ConfigBanner";
import { ExportVisibilitySettings } from "@/components/ExportVisibilitySettings";
import CredentialDetailModal from "@/components/CredentialDetailModal";
import { useToast } from "@/components/Toast";
import { useWallet, usePreviewMode } from "@/lib/wallet-context";
import { removeCredential, type Credential } from "@/lib/credential";
import { useWarmProver } from "@/lib/use-warm-prover";
import { useCredentialStore } from "@/lib/hooks/useCredentialStore";
import { useImportExport } from "@/lib/hooks/useImportExport";
import { useProofApproval } from "@/lib/hooks/useProofApproval";
import { useTransferImportParam } from "@/lib/hooks/useTransferImportParam";
import { useTransferQuery } from "@/lib/hooks/holder/useTransferQuery";
import { useCredentialTriage } from "@/lib/hooks/holder/useCredentialTriage";
import { usePortfolioFilter } from "@/lib/hooks/holder/usePortfolioFilter";

// ── Components ────────────────────────────────────────────────────────────────
import { CredCard, type BatchSelection } from "@/components/holder/CredCard";
import { CredListSkeleton } from "@/components/holder/CredListSkeleton";
import { SectionLabel } from "@/components/holder/SectionLabel";
import { ImportPanel } from "@/components/holder/ImportPanel";
import { BatchBar } from "@/components/holder/BatchBar";
import { ConfirmRemoveModal } from "@/components/holder/ConfirmRemoveModal";
import { SponsorBanner } from "@/components/holder/SponsorBanner";
import { GuardianRecoveryControl } from "@/components/holder/GuardianRecoveryControl";
import { ProofFlowView } from "@/components/holder/ProofFlowView";
import { BatchProofFlowView } from "@/components/holder/BatchProofFlowView";
import { CredentialExportPanel } from "@/components/holder/CredentialExportPanel";
import { CredentialErasurePanel } from "@/components/holder/CredentialErasurePanel";
 fix/issue-996-benchmark-provenance

import { EmptyCredentialsState } from "@/components/holder/EmptyCredentialsState";
import { PreviewWalletBanner } from "@/components/holder/PreviewWalletBanner";
import { CredentialSearchBar } from "@/components/holder/CredentialSearchBar";
import { CredentialSearchFilter } from "@/components/holder/CredentialSearchFilter";
import { ExpiryWarningBanner } from "@/components/holder/ExpiryWarningBanner";
import { AccountPortfolioSwitcher } from "@/components/holder/AccountPortfolioSwitcher";
import { ExpiryBanner } from "@/components/holder/ExpiryBanner";
import {
  getPortfolioAccounts,
  recordConnectedAccount,
  getActivePortfolioAccount,
  setActivePortfolioAccount,
  filterCredentialsByAccount,
  type PortfolioAccount,
} from "@/lib/account-portfolio";

 main
import type { PageView, BulkAction } from "./types";

// The encrypted-transfer modals are heavy (crypto.ts PBKDF2/AES-GCM, QR
// rendering) and only needed when the user actually starts a transfer â€” load
// them lazily so the holder route's 15 kB bundle budget stays intact.
 fix/issue-996-benchmark-provenance
const TransferExportModal = dynamic(() => import("@/components/TransferExportModal").then((m) => m.TransferExportModal), { ssr: false });
const TransferImportModal = dynamic(() => import("@/components/TransferImportModal").then((m) => m.TransferImportModal), { ssr: false });
const ExportDataModal = dynamic(() => import("@/components/ExportDataModal").then((m) => m.ExportDataModal), { ssr: false });
const DisclosurePreviewModal = dynamic(() => import("@/components/holder/DisclosurePreviewModal").then((m) => m.DisclosurePreviewModal), { ssr: false });

const TransferExportModal = dynamic(
  () => import("@/components/TransferExportModal").then((m) => m.TransferExportModal),
  { ssr: false },
);
const TransferImportModal = dynamic(
  () => import("@/components/TransferImportModal").then((m) => m.TransferImportModal),
  { ssr: false },
);
const ExportDataModal = dynamic(
  () => import("@/components/ExportDataModal").then((m) => m.ExportDataModal),
  { ssr: false },
);
const DisclosurePreviewModal = dynamic(
  () => import("@/components/holder/DisclosurePreviewModal").then((m) => m.DisclosurePreviewModal),
  { ssr: false },
);
const ShortcutCheatSheetModal = dynamic(
  () => import("@/components/ShortcutCheatSheetModal").then((m) => m.ShortcutCheatSheetModal),
  { ssr: false },
);
 main

function HolderInner() {
  const { address, walletId, connect, restoring } = useWallet();
  // While a saved wallet is restoring, `address` is briefly empty. Treating that
  // as preview mode flashes demo credentials and banners before swapping in the
  // real list, so hold loading UI until the restore settles.
  const isPreview = usePreviewMode() && !restoring;
  const toast = useToast();

  // ── Credential store ───────────────────────────────────────────────────────
  const { creds, loading, reload, save, remove, markCredentialProved, markCredentialsProved } =
    useCredentialStore();
  // Show placeholders while credentials hydrate — never the "no credentials"
  // empty state, which would then be replaced by a populated list.
  const showSkeleton = loading && !isPreview;

  const { downloadBackup } = useImportExport();

  const [view, setView] = useState<PageView>({ kind: "list" });
  const proofApproval = useProofApproval(setView);
  const [importing, setImporting] = useState(false);
  const [detailCred, setDetailCred] = useState<Credential | null>(null);
  const [transferCred, setTransferCred] = useState<Credential | null>(null);
  const { importPayload, setImportPayload } = useTransferQuery();
  const [showExportModal, setShowExportModal] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [confirmBulkAction, setConfirmBulkAction] = useState<BulkAction | null>(null);
  const [filteredCreds, setFilteredCreds] = useState<Credential[] | null>(null);

 fix/issue-996-benchmark-provenance
  // A transfer QR opened directly (native camera app -> /holder?import=...)
  // lands here with the payload already in the URL â€” prompt for the
  // passphrase immediately, and strip it from the URL so a refresh or the
  // back button doesn't re-trigger the prompt or leave ciphertext in history.
  useEffect(() => {
    const payload = searchParams.get(IMPORT_PARAM);
    if (!payload) return;
    setImportPayload(payload);
    router.replace("/holder");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const displayCreds = isPreview ? PREVIEW_CREDENTIALS : creds;
  const unproved = displayCreds.filter((c) => proofStatus(c) === "unproved");
  const expiringSoon = displayCreds
    .filter((c) => proofStatus(c) === "proved" && isExpiringSoon(c, 7))
    .sort((a, b) => daysRemaining(a) - daysRemaining(b));
  const activeProved = displayCreds.filter(
    (c) => proofStatus(c) === "proved" && !isExpiringSoon(c, 7),
  );
  const expired = displayCreds.filter((c) => proofStatus(c) === "expired");

  // Warm the UltraHonk backend for whatever credential types the user still
  // needs to prove, in the background, once the wallet is actually connected
  // (never in preview mode â€” there's nothing real to prove yet). Only the
  // types actually present in `unproved` are warmed, not all seven circuits,
  // to avoid paying wasm-init cost for types the user has no credential for.
  const unprovedTypes = Array.from(new Set(unproved.map((c) => c.type)));
  useWarmProver(unprovedTypes, Boolean(address));

  // Batch selection enforces both on-chain limits (size + one per type) before
  // anything is proved â€” see useBatchSelection.

  // Prompt for passphrase if transfer payload is in URL
  useTransferImportParam(setImportPayload);

  const portfolio = usePortfolioFilter(creds, isPreview, address);
  const displayCreds = portfolio.displayCreds;
  // The search filter's result (possibly empty); all credentials until it reports or when there are none.
  const workingCreds = displayCreds.length > 0 && filteredCreds ? filteredCreds : displayCreds;
  const anyModalOpen = Boolean(
    detailCred ||
    transferCred ||
    importPayload ||
    showExportModal ||
    showShortcutsModal ||
    proofApproval.creds ||
    confirmBulkAction,
  );
  const triage = useCredentialTriage({
    creds: workingCreds,
    address: address || "",
    isEnabled: view.kind === "list" && !anyModalOpen,
    onBatchError: toast.error,
    onInspect: setDetailCred,
    onProve: (c) => proofApproval.request({ kind: "single", cred: c }),
    onExport: () => setShowExportModal(true),
    onOpenHelp: () => setShowShortcutsModal(true),
  });
  const { unproved, expiringSoon, activeProved, expired, batch } = triage;
 main
  const {
    selectedCommitments,
    selectedCreds,
    atBatchLimit,
    canBatch,
    canSubmitBatch,
    blockedReason,
    toggleSelected,
    selectEligible,
    clearSelection,
  } = batch;

  // Warm UltraHonk backend for unproved credential types
  const unprovedTypes = Array.from(new Set(unproved.map((c) => c.type)));
  useWarmProver(unprovedTypes, Boolean(address));

  // Bulk removal is sequential on purpose: removeCredential is a
  // read-modify-write of the whole list, so concurrent calls would race.
  async function executeBulkRemove(commitments: string[]) {
    for (const commitment of commitments) {
      await removeCredential(commitment);
    }
    reload();
    clearSelection();
    setConfirmBulkAction(null);
  }

  /** One credential card â€” shared by every section below. */
  function renderCred(c: Credential, selection?: BatchSelection) {
    return (
      <CredCard
        key={c.commitment}
        c={c}
        address={address}
        onProve={() => proofApproval.request({ kind: "single", cred: c })}
        onRemove={() => remove(c.commitment)}
        onInspect={() => setDetailCred(c)}
        isPreview={isPreview}
        selection={selection}
        isActive={triage.activeCommitment === c.commitment}
        cardRef={(el) => triage.setCardRef(c.commitment, el)}
      />
    );
  }

  return (
    <>
      <div className="between" style={{ marginBottom: "2.5rem" }}>
        <div>
          <span className="eyebrow">Holder</span>
          <h1 style={{ fontSize: "2rem", marginTop: "0.35rem" }}>Your credentials</h1>
        </div>
        <div className="row" style={{ gap: "0.75rem", alignItems: "center" }}>
          {portfolio.accounts.length > 0 && (
            <AccountPortfolioSwitcher
              accounts={portfolio.accounts}
              activeAddress={portfolio.activeAddress}
              onSelectAccount={portfolio.selectAccount}
            />
          )}
          {/* Selective disclosure presets (#386): a named, shareable bundle
              of several claim types â€” defined and shared from its own page
              rather than crowding this one, but linked from here since the
              issue asks for the entry point to live on the holder page. */}
          <a href="/presets" className="btn btn-secondary">
            Presets
          </a>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => setShowExportModal(true)}
            id="btn-open-export-modal"
          >
            <IconFileExport size={15} style={{ marginRight: "0.3rem" }} />
            Export Data
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setShowShortcutsModal(true)}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            id="btn-keyboard-shortcuts"
          >
            <IconKeyboard size={16} aria-hidden="true" />
          </button>
          <WalletButton />
        </div>
      </div>

      <OnboardingNudge />
      {/* Search and filter for credential inventory (Issue #902) */}
      {displayCreds.length > 0 && <CredentialSearchFilter credentials={displayCreds} onFilteredChange={setFilteredCreds} />}

      <ConfigBanner />

      <WalletOnboarding />

      {/* Hardware-wallet credential management guide (#1040). */}
      {walletId === "ledger" && <LedgerGuide address={address} />}

      <SponsorBanner />

      {isPreview && <PreviewWalletBanner onConnect={connect} />}

      {view.kind === "single" ? (
        <ProofFlowView
          cred={view.cred}
          holder={address}
          onBack={() => setView({ kind: "list" })}
          onProved={(txHash) => markCredentialProved(view.cred.commitment, txHash)}
        />
      ) : view.kind === "batch" ? (
        <BatchProofFlowView
          creds={view.creds}
          holder={address}
          onBack={() => setView({ kind: "list" })}
          onProved={(txHash, commitments) => markCredentialsProved(commitments, txHash)}
        />
      ) : (
 fix/issue-996-benchmark-provenance
        <div className="stack reveal" style={{ gap: "1.5rem" }}>
          {/* -- Expiry warning banner -- */}
          {(expiringSoon.length > 0 || expired.length > 0) && (
            <div
              role="status"
              aria-live="polite"
              className="card"
              style={{
                padding: "0.85rem 1.15rem",
                backgroundColor: expired.length > 0 ? "rgba(239, 68, 68, 0.08)" : "rgba(234, 179, 8, 0.08)",
                borderColor: expired.length > 0 ? "rgba(239, 68, 68, 0.3)" : "rgba(234, 179, 8, 0.3)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "1rem",
                flexWrap: "wrap",
              }}
            >
              <div className="row" style={{ gap: "0.6rem", alignItems: "center" }}>
                <IconAlertTriangle
                  size={18}
                  style={{ color: expired.length > 0 ? "var(--danger)" : "var(--warn)", flexShrink: 0 }}

        <div className="stack reveal" style={{ gap: "1.5rem" }} aria-busy={showSkeleton}>
          {showSkeleton ? (
            <CredListSkeleton rows={3} />
          ) : (
            <>
              {/* ── Expiry warning banner ── */}
              {(expiringSoon.length > 0 || expired.length > 0) && (
                <ExpiryBanner
                  expiredCount={expired.length}
                  expiringSoonCount={expiringSoon.length}
 main
                />
              )}

 fix/issue-996-benchmark-provenance
          {/* -- Empty state -- */}
          {creds.length === 0 && !importing && (
            <div
              className="card"
              style={{ textAlign: "center", padding: "3.5rem 1.5rem", borderStyle: "dashed" }}
            >
              <IconCertificate size={30} stroke={1.3} color="var(--faint)" />
              <h3 style={{ margin: "1rem 0 0.4rem" }}>No credentials yet</h3>
              <p className="muted" style={{ fontSize: "0.875rem", maxWidth: 340, margin: "0 auto 1.5rem" }}>
                Get a credential from a trusted issuer, then generate a
                zero-knowledge proof to verify it on-chain.
              </p>
              <a href="/verify" className="btn btn-primary btn-sm" style={{ display: "inline-flex" }}>
                Get a credential
                <IconArrowRight size={14} />
              </a>
              <p
                className="faint"
                style={{ fontSize: "0.75rem", maxWidth: 380, margin: "1.25rem auto 0", lineHeight: 1.6 }}
              >
                Credentials are stored only in this browser&apos;s local storage â€” clearing
                site data, switching browsers/devices, or private mode erases them.{" "}
                <Link
                  href="/docs#storage"
                  style={{ color: "var(--accent)", textDecoration: "underline" }}
                >
                  Where your credentials live
                </Link>
              </p>
            </div>
          )}

          {/* -- Expiring soon (action recommended) -- */}
          {expiringSoon.length > 0 && (
            <div className="stack" style={{ gap: "0.6rem" }}>
              <SectionLabel>Expiring soon â€” Re-prove recommended</SectionLabel>
              {expiringSoon.map((c) => renderCred(c))}
            </div>
          )}

          {/* -- Expired (action required) -- */}
          {expired.length > 0 && (
            <div className="stack" style={{ gap: "0.6rem" }}>
              <SectionLabel>Expired proofs â€” Re-prove required</SectionLabel>
              <div
                className="between"
                style={{
                  marginBottom: "1rem",
                  padding: "0.75rem 1rem",
                  background: "rgba(239, 68, 68, 0.1)",
                  border: "1px solid rgba(239, 68, 68, 0.2)",
                  borderRadius: "8px",
                  alignItems: "center",
                }}
              >
                <span className="faint" style={{ fontSize: "0.85rem", color: "#fca5a5" }}>
                  {expired.length} expired credential{expired.length > 1 ? "s" : ""}
                </span>
                <button
                  className="btn btn-sm btn-ghost"
                  style={{ color: "#ef4444", borderColor: "rgba(239, 68, 68, 0.3)" }}
                  onClick={() =>
                    setConfirmBulkAction({
                      type: "clear-expired",
                      commitments: expired.map((c) => c.commitment),
                    })
                  }
                >
                  Clear all expired
                </button>
              </div>
              {expired.map((c) => renderCred(c))}
            </div>
          )}

          {/* -- Credentials to prove -- */}
          {unproved.length > 0 && (
            <div className="stack" style={{ gap: "0.6rem" }}>
              <SectionLabel>Ready to prove</SectionLabel>
              {unproved.map((c) =>
                renderCred(
                  c,
                  canBatch
                    ? {
                        checked: selectedCommitments.includes(c.commitment),
                        blockedReason: blockedReason(c),
                        onToggle: () => toggleSelected(c),

              {/* ── Empty state ── */}
              {creds.length === 0 && !importing && <EmptyCredentialsState />}

              {/* ── Credential search / filter ── */}
              {displayCreds.length > 0 && (
                <CredentialSearchBar
                  inputRef={triage.searchInputRef}
                  query={triage.searchQuery}
                  onChange={triage.setSearchQuery}
                  hasResults={triage.filteredCreds.length > 0}
                />
              )}

              {/* ── Expiring soon (action recommended) ── */}
              {expiringSoon.length > 0 && (
                <div className="stack" style={{ gap: "0.6rem" }}>
                  <SectionLabel>Expiring soon · Re-prove recommended</SectionLabel>
                  {expiringSoon.map((c) => renderCred(c))}
                </div>
              )}

              {/* ── Expired (action required) ── */}
              {expired.length > 0 && (
                <div className="stack" style={{ gap: "0.6rem" }}>
                  <SectionLabel>Expired proofs · Re-prove required</SectionLabel>
                  <div
                    className="between"
                    style={{
                      marginBottom: "1rem",
                      padding: "0.75rem 1rem",
                      background: "rgba(239, 68, 68, 0.1)",
                      border: "1px solid rgba(239, 68, 68, 0.2)",
                      borderRadius: "8px",
                      alignItems: "center",
                    }}
                  >
                    <span className="faint" style={{ fontSize: "0.85rem", color: "#fca5a5" }}>
                      {expired.length} expired credential{expired.length > 1 ? "s" : ""}
                    </span>
                    <button
                      className="btn btn-sm btn-ghost"
                      style={{ color: "#ef4444", borderColor: "rgba(239, 68, 68, 0.3)" }}
                      onClick={() =>
                        setConfirmBulkAction({
                          type: "clear-expired",
                          commitments: expired.map((c) => c.commitment),
                        })
 main
                      }
                    >
                      Clear all expired
                    </button>
                  </div>
                  {expired.map((c) => renderCred(c))}
                </div>
              )}

              {/* ── Credentials to prove ── */}
              {unproved.length > 0 && (
                <div className="stack" style={{ gap: "0.6rem" }}>
                  <SectionLabel>Ready to prove</SectionLabel>
                  {unproved.map((c) =>
                    renderCred(
                      c,
                      canBatch
                        ? {
                            checked: selectedCommitments.includes(c.commitment),
                            blockedReason: blockedReason(c),
                            onToggle: () => toggleSelected(c),
                          }
                        : undefined,
                    ),
                  )}
                  {/* Select up to MAX_BATCH_SIZE credentials of distinct types
                      and prove them in one transaction. */}
                  {canBatch && (
                    <BatchBar
                      selectedCount={selectedCreds.length}
                      atBatchLimit={atBatchLimit}
                      canSubmitBatch={canSubmitBatch}
                      onProveBatch={() =>
                        proofApproval.request({ kind: "batch", creds: selectedCreds })
                      }
                      onClear={clearSelection}
                      onSelectEligible={selectEligible}
                      onRemoveSelected={() =>
                        setConfirmBulkAction({
                          type: "remove-selected",
                          commitments: selectedCommitments,
                        })
                      }
                    />
                  )}
                </div>
              )}

 fix/issue-996-benchmark-provenance
          {/* -- Active proved -- */}
          {activeProved.length > 0 && (
            <div className="stack" style={{ gap: "0.6rem" }}>
              <SectionLabel>On-chain â€” active proofs</SectionLabel>
              {activeProved.map((c) => renderCred(c))}
            </div>
          )}

              {/* ── Active proved ── */}
              {activeProved.length > 0 && (
                <div className="stack" style={{ gap: "0.6rem" }}>
                  <SectionLabel>On-chain · active proofs</SectionLabel>
                  {activeProved.map((c) => renderCred(c))}
                </div>
              )}
 main

              {!address && creds.length > 0 && (
                <p className="faint" style={{ fontSize: "0.8125rem" }}>
                  Connect a wallet to generate and submit proofs.
                </p>
              )}

 fix/issue-996-benchmark-provenance
          {importing ? (
            <ImportPanel
              onImport={(c) => {
                save(c);
                setImporting(false);
              }}
              onCancel={() => setImporting(false)}
            />
          ) : (
            <div className="stack" style={{ gap: "0.55rem" }}>
              <div className="row" style={{ gap: "0.6rem", flexWrap: "wrap" }}>
                <button className="btn btn-ghost btn-sm" onClick={() => setImporting(true)}>
                  <IconPlus size={14} />
                  Import credential JSON
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={downloadBackup}
                  disabled={creds.length === 0}
                  title={creds.length === 0 ? "No credentials to back up yet" : "Download a JSON backup of all credentials"}
                >
                  <IconDownload size={14} />
                  Export backup
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => setShowExportModal(true)}
                  id="btn-export-data-action"
                  title="Request scoped exports with secure expiring download links"
                >
                  <IconFileExport size={14} />
                  Export data
                </button>
                <GuardianRecoveryControl hasCredentials={creds.length > 0} onRestored={reload} />
              </div>
              <p className="faint" style={{ fontSize: "0.75rem", maxWidth: 560, lineHeight: 1.6, margin: 0 }}>
                Credentials live only in this browser (localStorage) â€” export a backup
                before clearing site data or switching devices, and restore it here with{" "}
                &ldquo;Import credential JSON&rdquo;.{" "}
                <Link
                  href="/docs#storage"
                  style={{ color: "var(--accent)", textDecoration: "underline" }}
                >
                  Where your credentials live
                </Link>
              </p>
              <ExportVisibilitySettings />
            </div>

              {/* ── Import / export ── */}
              {importing ? (
                <ImportPanel
                  onImport={(c) => {
                    save(c);
                    setImporting(false);
                  }}
                  onCancel={() => setImporting(false)}
                />
              ) : (
                <div className="stack" style={{ gap: "0.55rem" }}>
                  <div className="row" style={{ gap: "0.6rem", flexWrap: "wrap" }}>
                    <button className="btn btn-ghost btn-sm" onClick={() => setImporting(true)}>
                      <IconPlus size={14} />
                      Import credential JSON
                    </button>
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={downloadBackup}
                      disabled={creds.length === 0}
                      title={
                        creds.length === 0
                          ? "No credentials to back up yet"
                          : "Download a JSON backup of all credentials"
                      }
                    >
                      <IconDownload size={14} />
                      Export backup
                    </button>
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => setShowExportModal(true)}
                      id="btn-export-data-action"
                      title="Request scoped exports with secure expiring download links"
                    >
                      <IconFileExport size={14} />
                      Export data
                    </button>
                    <GuardianRecoveryControl
                      hasCredentials={creds.length > 0}
                      onRestored={reload}
                    />
                  </div>
                  <p
                    className="faint"
                    style={{ fontSize: "0.75rem", maxWidth: 560, lineHeight: 1.6, margin: 0 }}
                  >
                    Credentials live only in this browser (localStorage) — export a backup before
                    clearing site data or switching devices, and restore it here with “Import
                    credential JSON”.{" "}
                    <Link
                      href="/docs#storage"
                      style={{ color: "var(--accent)", textDecoration: "underline" }}
                    >
                      Where your credentials live
                    </Link>
                  </p>
                  <ExportVisibilitySettings />
                </div>
              )}
            </>
 main
          )}
        </div>
      )}

      <CredentialErasurePanel onErased={reload} />

      <CredentialExportPanel />

      {detailCred && (
        <CredentialDetailModal
          // ClaimParams is an interface, so it isn't assignable to the modal's
          // Record<string, unknown> prop without a cast.
          credential={detailCred as any}
          onClose={() => setDetailCred(null)}
          onTransfer={(c) => {
            setDetailCred(null);
            setTransferCred(c as Credential);
          }}
        />
      )}

      {transferCred && (
        <TransferExportModal cred={transferCred} onClose={() => setTransferCred(null)} />
      )}

      {importPayload && (
        <TransferImportModal
          payload={importPayload}
          onImported={(c) => {
            save(c);
            setImportPayload(null);
            toast.success(`Imported ${c.title}`);
          }}
          onClose={() => setImportPayload(null)}
        />
      )}

      <ExportDataModal
        isOpen={showExportModal}
        onClose={() => setShowExportModal(false)}
        userAddress={address || undefined}
        isAdmin={false}
      />

      {proofApproval.creds && (
        <DisclosurePreviewModal
          creds={proofApproval.creds}
          holder={address}
          onApprove={proofApproval.approve}
          onCancel={proofApproval.cancel}
        />
      )}

      {confirmBulkAction && (
        <ConfirmRemoveModal
          count={confirmBulkAction.commitments.length}
          label={
            confirmBulkAction.type === "clear-expired"
              ? "Clear Expired Credentials?"
              : "Remove Selected Credentials?"
          }
          onConfirm={() => executeBulkRemove(confirmBulkAction.commitments)}
          onCancel={() => setConfirmBulkAction(null)}
        />
      )}

      {showShortcutsModal && (
        <ShortcutCheatSheetModal onClose={() => setShowShortcutsModal(false)} />
      )}
    </>
  );
}

// useSearchParams() must be inside a Suspense boundary in the App Router.
export default function HolderPageClient() {
  return (
    <Suspense fallback={null}>
      <HolderInner />
    </Suspense>
  );
}

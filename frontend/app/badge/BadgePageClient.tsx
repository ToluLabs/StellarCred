"use client";

import { Suspense, useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { IconCheck, IconX, IconLoader2, IconQuestionMark } from "@tabler/icons-react";
import { CredentialBrand } from "@/components/CredentialBrand";
import { truncateHash } from "@/lib/format";
import { isVerified } from "@/lib/contracts";
import { classifyRpcError, type RpcIssue } from "@/lib/rpc-health";

/**
 * The embedded badge reads ProofRegistry for one (wallet, claim) pair.
 *
 * Degraded mode (Issue #634): the badge has three outcomes, not two. A read
 * that never reached the ledger renders as "Unknown — network unavailable" in
 * amber, never as "Not verified": an embedded badge that says "not verified"
 * during an outage misleads every third party that embeds it.
 */
type BadgeStatus = "loading" | "verified" | "unverified" | "unknown";

/** Re-check cadence while the network is unreachable, in ms. */
const UNKNOWN_RETRY_MS = 10_000;

function BadgeContent() {
  const searchParams = useSearchParams();
  const wallet = searchParams.get("wallet") || "";
  const claim = searchParams.get("claim") || searchParams.get("type") || "kyc";
  const requestedTheme = searchParams.get("theme");
  const theme = requestedTheme === "light" || requestedTheme === "auto" ? requestedTheme : "dark";
  const isCompact = searchParams.get("compact") === "1" || searchParams.get("compact") === "true";

  const [status, setStatus] = useState<BadgeStatus>("loading");
  const [issue, setIssue] = useState<RpcIssue | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!wallet) {
      setStatus("unverified");
      setIssue(null);
      return;
    }

    let isMounted = true;
    setStatus("loading");
    void (async () => {
      try {
        const result = await isVerified(wallet, claim);
        if (!isMounted) return;
        // `unknown` means the ledger never answered — a failed read is not a
        // negative result and must not render as one.
        setStatus(result.status === "unknown" ? "unknown" : result.status);
        setIssue(result.status === "unknown" ? result.issue : null);
      } catch (err) {
        if (!isMounted) return;
        setStatus("unknown");
        setIssue(classifyRpcError(err));
      }
    })();

    return () => {
      isMounted = false;
    };
  }, [wallet, claim, nonce]);

  // While the read cannot be completed, keep trying: the badge heals itself
  // once the node is back instead of staying "Unknown" until someone reloads.
  useEffect(() => {
    if (status !== "unknown") return;
    const timer = setTimeout(() => setNonce((n) => n + 1), UNKNOWN_RETRY_MS);
    return () => clearTimeout(timer);
  }, [status, nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);

  const claimLabels: Record<string, string> = {
    kyc: "KYC",
    age: "Age 18+",
    funds: "Funds",
    income: "Income",
    jurisdiction: "Jurisdiction",
    accreditation: "Accredited",
    employment: "Employment",
  };

  const claimText = claimLabels[claim.toLowerCase()] || claim.toUpperCase();

  const title =
    status === "loading"
      ? "Verifying StellarCred claim on-chain..."
      : status === "verified"
        ? `StellarCred: ${claimText} Verified for ${wallet}`
        : status === "unknown"
          ? `StellarCred: ${claimText} status unknown — ${
              issue?.message ?? "the network could not be reached"
            } This is not a rejection.`
          : `StellarCred: ${claimText} Not Verified`;

  return (
    <div className="credential-badge-embed" data-badge-theme={theme} data-compact={isCompact}>
      <a
        className="credential-badge-link"
        href="https://stellarcred.xyz"
        target="_blank"
        rel="noopener noreferrer"
        title={title}
        aria-label={title}
        data-status={status}
      >
        <span className="credential-badge-status-icon" aria-hidden="true">
          {status === "loading" ? (
            <IconLoader2 size={isCompact ? 12 : 14} className="animate-spin" />
          ) : status === "verified" ? (
            <IconCheck size={isCompact ? 12 : 14} stroke={2.5} />
          ) : status === "unknown" ? (
            <IconQuestionMark size={isCompact ? 12 : 14} stroke={2.5} />
          ) : (
            <IconX size={isCompact ? 12 : 14} stroke={2.5} />
          )}
        </span>

        <div className="credential-badge-copy">
          <div className="credential-badge-heading">
            <CredentialBrand />
            <span className="credential-badge-claim">{claimText}</span>
          </div>
          {!isCompact && (
            <div className="credential-badge-status">
              {status === "loading"
                ? "Checking on-chain..."
                : status === "verified"
                  ? `Verified ${wallet ? `(${truncateHash(wallet)})` : ""}`.trim()
                  : status === "unknown"
                    ? "Unknown — network unavailable"
                    : "Not verified"}
            </div>
          )}
        </div>
      </a>

      {/* Recovering the badge must not require a reload of the embedding page. */}
      {status === "unknown" && !isCompact && (
        <button className="credential-badge-retry" type="button" onClick={retry}>
          Retry
        </button>
      )}
    </div>
  );
}

export default function BadgePageClient() {
  return (
    <Suspense
      fallback={
        <div className="credential-badge-embed credential-badge-loading" data-badge-theme="dark">
          Loading verification badge...
        </div>
      }
    >
      <BadgeContent />
    </Suspense>
  );
}

/**
 * StatusBadge — credential lifecycle status indicator.
 *
 * Displays one of four credential states with a colored dot, a clear text
 * label, and an optional accessible label override. Meets WCAG 2.1 AA
 * contrast by using the established design-token colors (--accent, --warn,
 * --danger, --muted) and never relying on color alone — the text label is
 * always present and the dot is aria-hidden.
 *
 * Usage:
 *   <StatusBadge status="active" />
 *   <StatusBadge status="revoked" className="ml-2" />
 */

import type { ReactElement } from "react";

// ── Types ─────────────────────────────────────────────────────────────────────

export type CredentialStatus = "active" | "revoked" | "expired" | "pending";

export interface StatusBadgeProps {
  /** Credential lifecycle state. */
  status: CredentialStatus;
  /**
   * Override the visible label text. When omitted the default label for the
   * status is used (Active, Revoked, Expired, Pending).
   */
  label?: string;
  /**
   * Additional CSS class names appended to the root element, allowing
   * consumers to adjust spacing or layout without overriding styles.
   */
  className?: string;
}

// ── Style map ────────────────────────────────────────────────────────────────
//
// Each entry maps to design-token colors already defined in globals.css.
// The dot uses `currentColor` so it inherits the text color automatically.
// WCAG AA contrast is maintained by the established token values:
//   --accent (#4aeaa4 on dark / #1a7a4a on light) — green, AA-passing
//   --warn   (#fac558) — amber, AA-passing
//   --danger (#ff7368) — red, AA-passing
//   --muted  (#a8a8b8) — neutral grey

const STATUS_STYLES: Record<
  CredentialStatus,
  { label: string; color: string; borderColor: string; background: string }
> = {
  active: {
    label: "Active",
    color: "var(--accent)",
    borderColor: "rgba(74, 234, 164, 0.32)",
    background: "rgba(74, 234, 164, 0.1)",
  },
  pending: {
    label: "Pending",
    color: "var(--warn)",
    borderColor: "rgba(250, 197, 88, 0.32)",
    background: "rgba(250, 197, 88, 0.1)",
  },
  expired: {
    label: "Expired",
    color: "var(--danger)",
    borderColor: "rgba(255, 115, 104, 0.32)",
    background: "rgba(255, 115, 104, 0.1)",
  },
  revoked: {
    label: "Revoked",
    color: "var(--danger)",
    borderColor: "rgba(255, 115, 104, 0.32)",
    background: "rgba(255, 115, 104, 0.1)",
  },
};

// ── Component ─────────────────────────────────────────────────────────────────

/**
 * Credential lifecycle status chip.
 *
 * - Renders a colored dot (aria-hidden) followed by a text label so the
 *   status is never communicated by color alone.
 * - Accepts an optional `label` override for localised or contextual text.
 * - Accepts an optional `className` for layout adjustments.
 * - Uses the project's established CSS token palette for WCAG AA contrast.
 */
export function StatusBadge({ status, label, className = "" }: StatusBadgeProps): ReactElement {
  const { label: defaultLabel, color, borderColor, background } = STATUS_STYLES[status];
  const displayLabel = label ?? defaultLabel;

  const rootClasses = ["badge", className].filter(Boolean).join(" ");

  return (
    <span
      className={rootClasses}
      data-status={status}
      style={{ color, borderColor, background }}
    >
      {/* Decorative dot — hidden from AT; the text label carries the meaning */}
      <span className="badge-dot" aria-hidden="true" />
      {displayLabel}
    </span>
  );
}

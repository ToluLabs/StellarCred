"use client";

import React from "react";

export interface EmptySearchStateProps {
  /** Heading displayed for the empty state. */
  title?: string;
  /** Supporting message explaining how to recover from zero results. */
  description?: string;
  /** Optional callback invoked when the user clicks the reset action button. */
  onReset?: () => void;
  /** Label for the reset action button. */
  resetLabel?: string;
  /** Optional additional CSS class names for the container. */
  className?: string;
}

export const DEFAULT_EMPTY_SEARCH_TITLE = "No matching credentials found";
export const DEFAULT_EMPTY_SEARCH_DESCRIPTION =
  "Try adjusting your search query or clearing active filters to see all credentials.";
export const DEFAULT_RESET_LABEL = "Reset filters";

/**
 * Reusable, accessible empty-state component shown when credential search or
 * filter queries return zero items.
 */
export function EmptySearchState({
  title = DEFAULT_EMPTY_SEARCH_TITLE,
  description = DEFAULT_EMPTY_SEARCH_DESCRIPTION,
  onReset,
  resetLabel = DEFAULT_RESET_LABEL,
  className,
}: EmptySearchStateProps) {
  const containerClassName = [
    "empty-search-state",
    "flex flex-col items-center justify-center text-center",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <section
      role="status"
      aria-live="polite"
      className={containerClassName}
      style={{
        padding: "2rem 1.5rem",
        borderRadius: "var(--radius, 0.75rem)",
        border: "1px dashed var(--border, rgba(148, 163, 184, 0.35))",
      }}
    >
      <h2
        style={{
          margin: "0 0 0.5rem",
          fontSize: "1.125rem",
          fontWeight: 600,
        }}
      >
        {title}
      </h2>
      <p
        style={{
          margin: "0 0 1.25rem",
          maxWidth: "32rem",
          fontSize: "0.875rem",
          color: "var(--muted, #64748b)",
        }}
      >
        {description}
      </p>
      {onReset ? (
        <button
          type="button"
          onClick={onReset}
          className="btn focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500"
        >
          {resetLabel}
        </button>
      ) : null}
    </section>
  );
}

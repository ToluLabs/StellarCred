/**
 * LoadingSkeleton — reusable loading placeholder for credential cards and
 * detail panels.
 *
 * The wrapper is a single `role="status"` live region with an `aria-label`, so
 * screen readers announce the loading state once. The placeholder rows are
 * decorative and hidden from the accessibility tree. Each row uses the shared
 * `.skeleton` shimmer plus Tailwind's `animate-pulse` utility.
 */

export interface LoadingSkeletonProps {
  /** Number of placeholder rows to render. Defaults to 3. */
  rows?: number;
  /** Screen-reader label for the status region. Defaults to "Loading". */
  label?: string;
  /** Additional className for the outer container. */
  className?: string;
}

export function LoadingSkeleton({
  rows = 3,
  label = "Loading",
  className = "",
}: LoadingSkeletonProps) {
  const rowCount = Math.max(0, Math.floor(rows));

  return (
    <div
      role="status"
      aria-label={label}
      aria-live="polite"
      aria-busy="true"
      className={["flex flex-col gap-3", className].filter(Boolean).join(" ")}
    >
      {Array.from({ length: rowCount }, (_, index) => (
        <div
          key={index}
          data-testid="loading-skeleton-row"
          aria-hidden="true"
          className="animate-pulse skeleton skeleton-line"
          style={{ width: "100%" }}
        />
      ))}
    </div>
  );
}

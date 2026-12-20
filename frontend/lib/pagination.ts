export interface PaginationSummaryInput {
  page: number;
  pageSize: number;
  totalItems: number;
}

export interface PaginationSummary {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  startItem: number;
  endItem: number;
  hasPrev: boolean;
  hasNext: boolean;
}

/**
 * Computes 1-based pagination metadata for credential and issuer tables.
 *
 * Out-of-range page numbers are clamped safely, and empty datasets
 * (`totalItems === 0`) return zeroed item indices without negative values.
 */
export function getPaginationSummary({
  page,
  pageSize,
  totalItems,
}: PaginationSummaryInput): PaginationSummary {
  const safePageSize =
    Number.isFinite(pageSize) && pageSize >= 1 ? Math.floor(pageSize) : 1;
  const safeTotalItems = Number.isFinite(totalItems)
    ? Math.max(0, Math.floor(totalItems))
    : 0;

  if (safeTotalItems === 0) {
    return {
      page: 1,
      pageSize: safePageSize,
      totalItems: 0,
      totalPages: 0,
      startItem: 0,
      endItem: 0,
      hasPrev: false,
      hasNext: false,
    };
  }

  const totalPages = Math.ceil(safeTotalItems / safePageSize);
  const normalizedPage = Number.isFinite(page) ? Math.floor(page) : 1;
  const clampedPage = Math.min(Math.max(normalizedPage, 1), totalPages);
  const startItem = (clampedPage - 1) * safePageSize + 1;
  const endItem = Math.min(clampedPage * safePageSize, safeTotalItems);

  return {
    page: clampedPage,
    pageSize: safePageSize,
    totalItems: safeTotalItems,
    totalPages,
    startItem,
    endItem,
    hasPrev: clampedPage > 1,
    hasNext: clampedPage < totalPages,
  };
}

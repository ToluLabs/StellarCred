/**
 * pagination.ts — Query-string pagination parser and bounds validator.
 *
 * List endpoints accept `limit` and `offset` query parameters. This helper
 * normalizes both values in one place:
 *   - missing or invalid values fall back to safe defaults (20 / 0),
 *   - `limit` is capped at a configurable upper bound (default 100),
 *   - only non-negative base-10 integers are accepted (no floats, signs,
 *     trailing characters, NaN, or Infinity).
 */

export const DEFAULT_LIMIT = 20;
export const DEFAULT_OFFSET = 0;
export const DEFAULT_MAX_LIMIT = 100;

export interface PaginationOptions {
  /** Default limit when the query omits or passes an invalid `limit`. */
  defaultLimit?: number;
  /** Default offset when the query omits or passes an invalid `offset`. */
  defaultOffset?: number;
  /** Upper bound applied to the resolved `limit`. Defaults to 100. */
  maxLimit?: number;
}

export interface Pagination {
  limit: number;
  offset: number;
}

export type PaginationQuery = Record<string, unknown> | URLSearchParams;

/** Resolve a positive integer option, falling back to a safe default. */
function positiveIntOption(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : fallback;
}

/** Resolve a non-negative integer option, falling back to a safe default. */
function nonNegativeIntOption(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored >= 0 ? floored : fallback;
}

function readRaw(source: PaginationQuery, key: string): unknown {
  if (source instanceof URLSearchParams) {
    return source.get(key);
  }
  if (typeof source !== "object" || source === null) {
    return undefined;
  }
  return (source as Record<string, unknown>)[key];
}

/**
 * Parse a raw query value as a non-negative integer. Returns `null` when the
 * value is missing, negative, fractional, non-numeric, or unsafe.
 */
function parseNonNegativeInt(raw: unknown): number | null {
  let value = raw;
  // Express can hand back a string array for repeated query parameters.
  if (Array.isArray(value)) {
    value = value[0];
  }

  let candidate: number;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      return null;
    }
    candidate = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    candidate = Number(trimmed);
  } else {
    return null;
  }

  return Number.isSafeInteger(candidate) ? candidate : null;
}

/**
 * Parse `limit` and `offset` from a query object (or `URLSearchParams`).
 *
 * Invalid `limit` values (negative, NaN, non-numeric, zero) use the default
 * limit. Values above `maxLimit` are clamped to `maxLimit`. Invalid `offset`
 * values use the default offset (0). The result is always safe to pass to a
 * database query.
 */
export function parsePagination(
  query: PaginationQuery | null | undefined,
  options: PaginationOptions = {}
): Pagination {
  const maxLimit = positiveIntOption(options.maxLimit, DEFAULT_MAX_LIMIT);
  const defaultLimit = Math.min(
    positiveIntOption(options.defaultLimit, DEFAULT_LIMIT),
    maxLimit
  );
  const defaultOffset = nonNegativeIntOption(options.defaultOffset, DEFAULT_OFFSET);

  const source: PaginationQuery = query ?? {};

  const parsedLimit = parseNonNegativeInt(readRaw(source, "limit"));
  const limit =
    parsedLimit === null || parsedLimit < 1
      ? defaultLimit
      : Math.min(parsedLimit, maxLimit);

  const parsedOffset = parseNonNegativeInt(readRaw(source, "offset"));
  const offset = parsedOffset === null ? defaultOffset : parsedOffset;

  return { limit, offset };
}

/** Alias kept for call sites that prefer the explicit parameter-parser name. */
export const parsePaginationParams = parsePagination;

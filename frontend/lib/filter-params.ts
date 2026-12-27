/**
 * lib/filter-params.ts
 *
 * Pure, zero-dependency helpers for serializing and parsing filter state
 * objects (e.g. status, issuer, page, q) to and from URLSearchParams.
 *
 * Rules
 * ─────
 * Serializing
 *   • undefined, null, and empty-string values are omitted entirely.
 *   • All other values are coerced to string via String().
 *
 * Parsing
 *   • String values are trimmed; an all-whitespace value is treated as absent
 *     and falls back to the provided default (or undefined).
 *   • Numeric fields (declared via the `numericKeys` option) are parsed with
 *     Number(). Non-finite results and values ≤ 0 are treated as invalid and
 *     fall back to the provided default (or undefined).
 */

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * A filter state object: string | number values only, all optional.
 * Matches the shape of URL query parameters used for filter UI state.
 */
export type FilterState = Record<string, string | number | undefined | null>;

/**
 * Options for `parseFilterParams`.
 */
export interface ParseFilterOptions {
  /**
   * Keys whose values should be parsed as positive integers.
   * Any value that is non-finite, non-integer, or ≤ 0 is treated as invalid
   * and replaced with the corresponding `defaults` value (or dropped).
   */
  numericKeys?: ReadonlyArray<string>;
  /**
   * Default values applied when a key is absent or its value is invalid.
   * Only the provided keys are defaulted; absent keys without a default are
   * omitted from the result.
   */
  defaults?: FilterState;
}

// ── Serializer ───────────────────────────────────────────────────────────────

/**
 * Serialize a filter state object into a `URLSearchParams` instance.
 *
 * Keys with `undefined`, `null`, or `""` values are omitted so the resulting
 * query string stays clean (no `?status=&page=`).
 *
 * @example
 * ```ts
 * serializeFilterParams({ status: "active", page: 2, q: "" })
 * // → URLSearchParams { status: "active", page: "2" }
 * ```
 */
export function serializeFilterParams(state: FilterState): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(state)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  return params;
}

// ── Parser ───────────────────────────────────────────────────────────────────

/**
 * Parse a `URLSearchParams` (or a plain query string) into a typed filter
 * state object, applying whitespace trimming, numeric validation, and
 * caller-supplied defaults.
 *
 * @param input  A `URLSearchParams` instance, a raw query string (with or
 *               without a leading `?`), or a plain `Record<string, string>`.
 * @param opts   Parsing options: `numericKeys` and `defaults`.
 *
 * @example
 * ```ts
 * parseFilterParams("?status=active&page=2&q=", {
 *   numericKeys: ["page"],
 *   defaults: { page: 1 },
 * });
 * // → { status: "active", page: 2 }
 * ```
 */
export function parseFilterParams(
  input: URLSearchParams | string | Record<string, string>,
  opts: {
    numericKeys?: ReadonlyArray<string>;
    defaults?: FilterState;
  } = {},
): Record<string, string | number> {
  const { numericKeys = [], defaults = {} } = opts;
  const numericSet = new Set<string>(numericKeys);

  // Normalise input to URLSearchParams
  let params: URLSearchParams;
  if (input instanceof URLSearchParams) {
    params = input;
  } else if (typeof input === "string") {
    // Strip a leading "?" so the caller doesn't have to
    const qs = input.startsWith("?") ? input.slice(1) : input;
    params = new URLSearchParams(qs);
  } else {
    params = new URLSearchParams(input);
  }

  const result: Record<string, string | number> = {};

  // Apply defaults first so present-but-invalid values can overwrite them
  for (const [key, value] of Object.entries(defaults)) {
    if (value !== undefined && value !== null && value !== "") {
      result[key] = value as string | number;
    }
  }

  for (const [key, raw] of params.entries()) {
    const trimmed = raw.trim();

    // Blank after trimming → treat as absent; default (if any) already set
    if (trimmed === "") continue;

    if (numericSet.has(key)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
        // Invalid numeric value: leave the default in place (already written above)
        continue;
      }
      result[key] = n;
    } else {
      result[key] = trimmed;
    }
  }

  return result;
}

// ── Round-trip helper ────────────────────────────────────────────────────────

/**
 * Convert a filter state to a query string (with a leading `?`), ready to
 * append to a URL. Returns `""` when the state is empty or all values are
 * omitted.
 *
 * @example
 * ```ts
 * toQueryString({ status: "active", page: 2 })
 * // → "?status=active&page=2"
 * ```
 */
export function toQueryString(state: FilterState): string {
  const params = serializeFilterParams(state);
  const str = params.toString();
  return str ? `?${str}` : "";
}

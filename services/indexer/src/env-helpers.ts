/**
 * env-helpers.ts — Pure, typed helpers for parsing raw environment variables.
 * Prevents silent NaN / coercion bugs when reading configuration.
 */

/**
 * Parse a raw environment variable as a base-10 integer.
 * Returns `fallback` when `raw` is `undefined` or blank/whitespace-only.
 * Throws a descriptive error for non-integer input.
 */
export function parseIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Invalid integer environment value: "${raw}"`);
  }
  return parsed;
}

/**
 * Parse a raw environment variable as a boolean.
 * Accepts "true", "false", "1", "0" (case-insensitive, trimmed).
 * Returns `fallback` when `raw` is `undefined` or blank/whitespace-only.
 * Throws a descriptive error for unrecognized input.
 */
export function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  throw new Error(
    `Invalid boolean environment value: "${raw}" (expected "true", "false", "1", or "0")`,
  );
}

/**
 * Parse a comma-separated environment variable into a list of trimmed,
 * non-empty strings. Returns an empty array when `raw` is `undefined` or blank.
 */
export function parseListEnv(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

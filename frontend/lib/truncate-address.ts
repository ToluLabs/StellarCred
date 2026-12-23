/**
 * Format a long Stellar address or hash into a readable middle-truncated string
 * (for example, `GAAZI4...CWN7`).
 *
 * Returns the trimmed input unchanged when it is empty or its length is less
 * than or equal to `startChars + endChars + 3`.
 *
 * @param value - The Stellar address, contract ID, or hash to format.
 * @param startChars - Number of leading characters to preserve (default: `6`).
 * @param endChars - Number of trailing characters to preserve (default: `4`).
 * @returns The middle-truncated string, or the trimmed input when no truncation is needed.
 */
export function truncateAddress(
  value: string,
  startChars = 6,
  endChars = 4,
): string {
  if (!value) {
    return "";
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }

  const start = Math.max(0, startChars);
  const end = Math.max(0, endChars);

  if (trimmed.length <= start + end + 3) {
    return trimmed;
  }

  const prefix = start > 0 ? trimmed.slice(0, start) : "";
  const suffix = end > 0 ? trimmed.slice(-end) : "";

  return `${prefix}...${suffix}`;
}

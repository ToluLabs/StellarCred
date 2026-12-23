/**
 * correlation-id.ts — request correlation id resolution for the indexer.
 *
 * Every inbound HTTP request gets a stable correlation id that travels on the
 * `x-request-id` response header and is attached to the trace context, so a
 * caller (or a reverse proxy) can join its logs to this service's trace.
 *
 * The inbound `x-request-id` is honoured only when it is well-formed: an
 * attacker-controlled value that is too long, contains control characters, or
 * spans multiple lines could be used for header injection or log forging, so
 * anything outside the allowed character class and length is dropped and a
 * fresh id is generated instead.
 *
 * Uses only Node built-ins (`crypto.randomUUID`) — zero new dependencies.
 */

import { randomUUID } from "node:crypto";

/**
 * Longest correlation id we are willing to echo back. Bound to keep response
 * headers small and to deny header-injection attempts that rely on a very
 * long value.
 */
export const MAX_REQUEST_ID_LENGTH = 64;

/**
 * Allowed shape for an inbound correlation id: printable ASCII letters,
 * digits, underscore and hyphen only, 1..MAX_REQUEST_ID_LENGTH characters.
 * The character class excludes whitespace, CR/LF, quotes and other control
 * characters, so a multiline or injection-bearing value never matches.
 */
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Resolve a request correlation id from an inbound `x-request-id` header.
 *
 * - A well-formed value (matching {@link REQUEST_ID_RE}) is returned as-is so
 *   the caller's id is preserved end-to-end.
 * - A missing, empty, malformed, too-long or multiline value is rejected and a
 *   fresh UUIDv4 is generated with `crypto.randomUUID()`.
 *
 * @param inbound - The raw `x-request-id` header value as Express delivers it
 *   (`string`, `string[]`, or `undefined`).
 * @returns A safe correlation id to attach to the trace context and echo on
 *   the response.
 */
export function resolveRequestId(
  inbound: string | string[] | undefined,
): string {
  const value = firstHeaderValue(inbound);
  const trimmed = value?.trim();
  if (trimmed && REQUEST_ID_RE.test(trimmed)) {
    return trimmed;
  }
  return randomUUID();
}

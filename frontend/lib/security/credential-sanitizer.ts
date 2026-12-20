import DOMPurify from "dompurify";
import { z } from "zod";

/**
 * Property keys that can trigger prototype pollution or alter object behaviour
 * when copied into plain objects or parsed from untrusted JSON payloads.
 */
export const DANGEROUS_OBJECT_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const DEFAULT_MAX_TEXT_LENGTH = 512;
const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_CLAIM_PARAM_ENTRIES = 32;

/**
 * Bidirectional Unicode override / isolate characters commonly used in UI
 * spoofing attacks (e.g. Trojan Source / right-to-left filename/claim spoofing).
 */
const BIDI_AND_CONTROL_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;

/**
 * URI schemes that can execute script or load active content when interpolated
 * into attributes, links, or SVG/HTML contexts.
 */
const DANGEROUS_URI_SCHEME_RE =
  /(?:^|[\s"'(=])(?:javascript|vbscript|livescript|mocha|data\s*:\s*(?:text\/html|image\/svg\+xml|application\/xhtml\+xml))\s*:/gi;

export class PrototypePollutionError extends Error {
  readonly offendingKey: string;

  constructor(key: string) {
    super(`Rejected unsafe property key "${key}" (prototype pollution guard).`);
    this.name = "PrototypePollutionError";
    this.offendingKey = key;
  }
}

export interface SanitizeTextOptions {
  maxLength?: number;
}

/**
 * Returns true if `key` is a prototype-pollution or dangerous meta-property key.
 */
export function isDangerousObjectKey(key: string): boolean {
  return DANGEROUS_OBJECT_KEYS.has(key);
}

/**
 * Recursively inspects an unknown value for own dangerous keys (`__proto__`,
 * `constructor`, `prototype`, etc.). Uses `Object.getOwnPropertyNames` so
 * non-enumerable own properties are also detected.
 */
export function findDangerousKey(value: unknown, maxDepth = DEFAULT_MAX_DEPTH): string | null {
  if (maxDepth < 0 || value === null || typeof value !== "object") {
    return null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findDangerousKey(item, maxDepth - 1);
      if (found) return found;
    }
    return null;
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    if (isDangerousObjectKey(key)) {
      return key;
    }
    const child = (value as Record<string, unknown>)[key];
    const found = findDangerousKey(child, maxDepth - 1);
    if (found) return found;
  }

  return null;
}

/**
 * Parses an untrusted JSON string while rejecting any object containing
 * prototype-pollution keys (`__proto__`, `constructor`, `prototype`, etc.).
 *
 * Also checks the raw JSON object keys via a reviver so even `__proto__`
 * (which `JSON.parse` treats as a normal own property rather than mutating
 * `Object.prototype` directly, but which becomes dangerous on `Object.assign`,
 * spread, or deep-merge) is caught immediately at the trust boundary.
 */
export function safeJsonParse<T = unknown>(raw: string): T {
  let offendingKey: string | null = null;

  const parsed = JSON.parse(raw, (key, value) => {
    if (key !== "" && isDangerousObjectKey(key)) {
      offendingKey = key;
      return undefined;
    }
    return value;
  }) as T;

  if (offendingKey !== null) {
    throw new PrototypePollutionError(offendingKey);
  }

  const remaining = findDangerousKey(parsed);
  if (remaining !== null) {
    throw new PrototypePollutionError(remaining);
  }

  return parsed;
}

/**
 * Creates a clean, prototype-safe plain object copy, stripping or rejecting
 * dangerous keys and enforcing a strict nesting depth bound.
 */
export function sanitizePlainObject(
  input: unknown,
  options: { maxDepth?: number; rejectDangerousKeys?: boolean } = {},
): Record<string, unknown> {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const rejectDangerousKeys = options.rejectDangerousKeys ?? true;

  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected a plain object.");
  }

  const walk = (node: unknown, depth: number): unknown => {
    if (depth < 0) {
      throw new Error(`Object exceeds maximum allowed nesting depth (${maxDepth}).`);
    }
    if (node === null || node === undefined) return node;
    if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, depth - 1));
    }
    if (typeof node === "object") {
      const clean: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const key of Object.getOwnPropertyNames(node)) {
        if (isDangerousObjectKey(key)) {
          if (rejectDangerousKeys) {
            throw new PrototypePollutionError(key);
          }
          continue;
        }
        const desc = Object.getOwnPropertyDescriptor(node, key);
        if (!desc || !desc.enumerable) continue;
        clean[key] = walk(desc.value, depth - 1);
      }
      return { ...clean };
    }
    // Functions, symbols, bigints are never valid in untrusted credential data.
    return undefined;
  };

  return walk(input, maxDepth) as Record<string, unknown>;
}

/**
 * Fallback tag/script stripper used only in non-DOM SSR environments where
 * `window` is unavailable. In browser and jsdom environments, DOMPurify is
 * always invoked directly.
 */
function stripHtmlFallback(input: string): string {
  // Remove script/style/iframe/svg/object/embed blocks and their contents first.
  let out = input.replace(
    /<\s*(script|style|iframe|object|embed|svg|math)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
    "",
  );
  // Iteratively strip any remaining HTML tags (guards against nested `<scr<script>ipt>`).
  let prev = "";
  while (out !== prev) {
    prev = out;
    out = out.replace(/<[^>]*>/g, "");
  }
  return out;
}

/**
 * Sanitizes an untrusted credential attribute or claim value into safe plain
 * text suitable for rendering in verifier and holder dashboards.
 *
 * Defense-in-depth pipeline:
 * 1. Coerce only primitive values (`string | number | boolean`); non-primitives return `""`.
 * 2. Strip NUL, ASCII control characters, and Unicode bidi override characters.
 * 3. Pass through `DOMPurify.sanitize` with zero allowed tags and zero allowed
 *    attributes (or strict tag-stripping fallback during SSR without a DOM).
 * 4. Strip residual dangerous URI schemes (`javascript:`, `vbscript:`, `data:text/html`).
 * 5. Enforce a bounded length to prevent UI layout / rendering DoS.
 */
export function sanitizeCredentialText(
  value: unknown,
  options: SanitizeTextOptions = {},
): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return "";
  }

  const maxLength = options.maxLength ?? DEFAULT_MAX_TEXT_LENGTH;
  const raw = String(value).replace(BIDI_AND_CONTROL_RE, "");

  let cleaned: string;
  if (typeof window !== "undefined" && typeof DOMPurify?.sanitize === "function") {
    cleaned = DOMPurify.sanitize(raw, {
      ALLOWED_TAGS: [],
      ALLOWED_ATTR: [],
      KEEP_CONTENT: true,
    });
  } else {
    cleaned = stripHtmlFallback(raw);
  }

  // Defense-in-depth: neutralize dangerous URI schemes even in plain text
  // (protects callers that might later pass the sanitized string into an href/src).
  cleaned = cleaned.replace(DANGEROUS_URI_SCHEME_RE, (match) => {
    const leading = match[0];
    return leading && /[\s"'(=]/.test(leading) ? leading : "";
  });

  // Remove any tag-like remnants left from malformed unclosed tags, but
  // preserve standalone comparison operators: claim labels such as
  // "income > $200,000" and "age >= 18" are legitimate display text, and
  // stripping every angle bracket silently corrupts the attestation.
  cleaned = cleaned.replace(/<\/?[a-zA-Z][^>]*>?/g, "").replace(/<[!?][^>]*>?/g, "");

  if (cleaned.length > maxLength) {
    return cleaned.slice(0, maxLength);
  }
  return cleaned;
}

/**
 * Strict HTML sanitizer for contexts that explicitly require minimal inline
 * formatting. Forbids all active elements, SVG/MathML, forms, links, and
 * event-handler attributes.
 */
export function sanitizeCredentialHtml(value: string, maxLength = DEFAULT_MAX_TEXT_LENGTH): string {
  const raw = value.replace(BIDI_AND_CONTROL_RE, "");
  let cleaned: string;

  if (typeof window !== "undefined" && typeof DOMPurify?.sanitize === "function") {
    cleaned = DOMPurify.sanitize(raw, {
      ALLOWED_TAGS: ["b", "i", "em", "strong", "code", "span"],
      ALLOWED_ATTR: [],
      FORBID_TAGS: ["script", "style", "iframe", "object", "embed", "svg", "math", "form", "input"],
      FORBID_ATTR: [
        "onerror",
        "onload",
        "onclick",
        "onmouseover",
        "onfocus",
        "style",
        "href",
        "src",
        "xlink:href",
      ],
    });
  } else {
    cleaned = stripHtmlFallback(raw);
  }

  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

// ── Strict Zod Schemas for Untrusted Credential Claims & Attributes ──────────

const SafeKeySchema = z
  .string()
  .min(1)
  .max(64)
  .refine((k) => !isDangerousObjectKey(k), {
    message: "Unsafe object key is forbidden",
  });

const SafePrimitiveValueSchema = z.union([
  z.string().max(DEFAULT_MAX_TEXT_LENGTH),
  z.number().finite(),
  z.boolean(),
]);

const SafeClaimParamValueSchema = z.union([
  SafePrimitiveValueSchema,
  z.array(SafePrimitiveValueSchema).max(64),
]);

/**
 * Strict schema for `credential.claimParams` (e.g. `threshold_years`,
 * `threshold`, `restricted`, `mode`, or future verifier-facing claim parameters).
 * Rejects prototype-pollution keys, excessive entry counts, and nested objects.
 */
export const CredentialClaimParamsSchema = z
  .record(SafeKeySchema, SafeClaimParamValueSchema)
  .refine((obj) => Object.keys(obj).length <= DEFAULT_MAX_CLAIM_PARAM_ENTRIES, {
    message: `claimParams cannot exceed ${DEFAULT_MAX_CLAIM_PARAM_ENTRIES} entries`,
  });

export interface SanitizedCardField {
  label: string;
  value: string | null;
}

export const CardFieldSchema = z.object({
  label: z.string().max(128),
  value: z.string().max(DEFAULT_MAX_TEXT_LENGTH).nullable(),
});

/**
 * Validates and sanitizes an untrusted `claimParams` object into a safe
 * `Record<string, string>` for rendering in credential detail views.
 *
 * Returns a clean key/value map with all keys and values sanitized through
 * `sanitizeCredentialText`. Invalid or prototype-polluting entries are rejected
 * or stripped safely without mutating `Object.prototype`.
 */
export function sanitizeClaimParams(raw: unknown): Record<string, string> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return {};

  const safeObj = sanitizePlainObject(raw, { maxDepth: 3, rejectDangerousKeys: false });
  const parsed = CredentialClaimParamsSchema.safeParse(safeObj);

  const result: Record<string, string> = {};
  const source = parsed.success ? parsed.data : safeObj;
  let count = 0;

  for (const [rawKey, rawVal] of Object.entries(source)) {
    if (count >= DEFAULT_MAX_CLAIM_PARAM_ENTRIES) break;
    if (isDangerousObjectKey(rawKey)) continue;

    const cleanKey = sanitizeCredentialText(rawKey, { maxLength: 64 }).trim();
    if (!cleanKey || isDangerousObjectKey(cleanKey)) continue;

    let cleanVal: string;
    if (Array.isArray(rawVal)) {
      cleanVal = rawVal
        .slice(0, 64)
        .map((item) => sanitizeCredentialText(item))
        .filter((s) => s.length > 0)
        .join(", ");
    } else if (
      typeof rawVal === "string" ||
      typeof rawVal === "number" ||
      typeof rawVal === "boolean"
    ) {
      cleanVal = sanitizeCredentialText(rawVal);
    } else {
      continue;
    }

    result[cleanKey] = cleanVal;
    count++;
  }

  return result;
}

/**
 * Sanitizes an array of credential card display fields (`label` and `value`).
 */
export function sanitizeCardFields(
  fields: ReadonlyArray<{ label: string; value: string | null }>,
): SanitizedCardField[] {
  return fields.map((field) => ({
    label: sanitizeCredentialText(field.label, { maxLength: 128 }),
    value: field.value === null ? null : sanitizeCredentialText(field.value),
  }));
}

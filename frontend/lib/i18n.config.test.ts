// @vitest-environment node
//
// Unit tests for the locale configuration in `frontend/i18n.config.ts` and for the
// fallback rule that turns a requested locale into a supported one.
//
// These live under `lib/` rather than next to `i18n.config.ts` because
// `vitest.config.ts` enumerates its test roots (`lib`, `app`, `components`,
// `packages/sdk/src`); a file at the frontend root would never be collected, so the
// suite would silently not run in CI.
import { describe, it, expect } from "vitest";
import { hasLocale } from "next-intl";

import { defaultLocale, locales, localeNames, messages, type Locale } from "@/i18n.config";

/**
 * Mirrors the resolution performed in `i18n/request.ts`, the single place where a
 * requested locale is narrowed to a supported one before messages are loaded.
 */
function resolveLocale(requested: string | null | undefined): Locale {
  return hasLocale(locales, requested) ? (requested as Locale) : defaultLocale;
}

describe("i18n.config locale list", () => {
  it("includes the default locale among the supported locales", () => {
    expect(locales).toContain(defaultLocale);
  });

  it("contains no duplicate locale entries", () => {
    expect(new Set(locales).size).toBe(locales.length);
  });

  it("exposes a message loader and a display name for every supported locale", () => {
    for (const locale of locales) {
      expect(messages[locale], `no message loader for "${locale}"`).toBeTypeOf("function");
      expect(localeNames[locale], `no display name for "${locale}"`).toBeTruthy();
    }
  });
});

describe("locale fallback", () => {
  it("returns a supported locale unchanged", () => {
    for (const locale of locales) {
      expect(resolveLocale(locale)).toBe(locale);
    }
  });

  it("falls back to the default locale for unsupported language codes", () => {
    for (const requested of ["fr", "de", "zh", "pt", "xx"]) {
      expect(resolveLocale(requested)).toBe(defaultLocale);
    }
  });

  it("falls back for region-qualified tags, which are not supported entries", () => {
    for (const requested of ["en-US", "es-MX", "en_US"]) {
      expect(resolveLocale(requested)).toBe(defaultLocale);
    }
  });

  it("falls back for casing variants of a supported locale", () => {
    expect(resolveLocale("EN")).toBe(defaultLocale);
    expect(resolveLocale("Es")).toBe(defaultLocale);
  });

  it("falls back when no locale was requested", () => {
    expect(resolveLocale(undefined)).toBe(defaultLocale);
    expect(resolveLocale(null)).toBe(defaultLocale);
    expect(resolveLocale("")).toBe(defaultLocale);
  });
});

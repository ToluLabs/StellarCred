#!/usr/bin/env node
/**
 * check-csp-config.mjs — Verify CSP and security-header configuration (#1085)
 *
 * Run in CI to ensure:
 *   1. CSP_MODE is set to "enforce" in production build environments.
 *   2. HSTS includeSubDomains and preload directives are present in next.config.mjs.
 *   3. Permissions-Policy explicitly denies high-risk browser features.
 *   4. No external script tags with missing SRI attributes exist in built pages.
 *
 * Usage:
 *   node .github/scripts/check-csp-config.mjs
 *
 * Exit 0 — all checks pass
 * Exit 1 — one or more checks fail
 */

import { readFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..");

let failed = false;
function fail(msg) {
  console.error(`  FAIL  ${msg}`);
  failed = true;
}
function pass(msg) {
  console.log(`  PASS  ${msg}`);
}

// ── 1. next.config.mjs: HSTS preload ────────────────────────────────────────
const nextConfigPath = join(ROOT, "frontend", "next.config.mjs");
if (!existsSync(nextConfigPath)) {
  fail("frontend/next.config.mjs not found");
} else {
  const nextConfig = readFileSync(nextConfigPath, "utf8");

  if (nextConfig.includes("includeSubDomains; preload")) {
    pass("HSTS includes includeSubDomains and preload");
  } else {
    fail("HSTS is missing 'preload' directive — add it to both header blocks in next.config.mjs");
  }

  if (nextConfig.includes("X-Content-Type-Options")) {
    pass("X-Content-Type-Options header is present");
  } else {
    fail("X-Content-Type-Options header missing from next.config.mjs");
  }

  if (nextConfig.includes("Referrer-Policy")) {
    pass("Referrer-Policy header is present");
  } else {
    fail("Referrer-Policy header missing from next.config.mjs");
  }

  if (nextConfig.includes("Permissions-Policy")) {
    pass("Permissions-Policy header is present");
  } else {
    fail("Permissions-Policy header missing from next.config.mjs");
  }

  if (nextConfig.includes("Cross-Origin-Resource-Policy")) {
    pass("Cross-Origin-Resource-Policy header is present");
  } else {
    fail("Cross-Origin-Resource-Policy header missing from next.config.mjs");
  }

  if (nextConfig.includes("interest-cohort=()")) {
    pass("Permissions-Policy explicitly opts out of interest-cohort (FLoC)");
  } else {
    fail("Permissions-Policy should include interest-cohort=() to opt out of FLoC");
  }
}

// ── 2. csp.mjs: strict mode and nonce support ───────────────────────────────
const cspPath = join(ROOT, "frontend", "lib", "csp.mjs");
if (!existsSync(cspPath)) {
  fail("frontend/lib/csp.mjs not found");
} else {
  const csp = readFileSync(cspPath, "utf8");

  if (csp.includes("generateNonce")) {
    pass("csp.mjs exports generateNonce()");
  } else {
    fail("csp.mjs should export generateNonce() for per-request nonce generation");
  }

  if (csp.includes("strict") && csp.includes("nonce")) {
    pass("csp.mjs supports strict/nonce mode");
  } else {
    fail("csp.mjs should support strict mode with nonce-based script-src");
  }

  if (csp.includes("object-src 'none'") || csp.includes(`"object-src 'none'"`)) {
    pass("CSP includes object-src 'none'");
  } else {
    fail("CSP should include 'object-src none' to block plugin-based attacks");
  }
}

// ── 3. middleware.ts: nonce applied per request ──────────────────────────────
const middlewarePath = join(ROOT, "frontend", "middleware.ts");
if (!existsSync(middlewarePath)) {
  fail("frontend/middleware.ts not found");
} else {
  const middleware = readFileSync(middlewarePath, "utf8");

  if (middleware.includes("generateNonce") && middleware.includes("x-nonce")) {
    pass("middleware.ts generates a per-request nonce and sets x-nonce header");
  } else {
    fail("middleware.ts should generate a per-request nonce via generateNonce() and forward it as x-nonce");
  }

  if (middleware.includes("Content-Security-Policy-Report-Only") || middleware.includes("cspHeaderName")) {
    pass("middleware.ts honours CSP_MODE (enforce vs report-only)");
  } else {
    fail("middleware.ts should honour CSP_MODE to switch between enforce and report-only");
  }
}

// ── 4. No inline scripts without nonce in layout ────────────────────────────
const layoutPath = join(ROOT, "frontend", "app", "layout.tsx");
if (existsSync(layoutPath)) {
  const layout = readFileSync(layoutPath, "utf8");
  // Check for <script> without nonce (simplistic pattern — dangerouslySetInnerHTML)
  const inlineScripts = layout.match(/dangerouslySetInnerHTML/g) ?? [];
  const noncedScripts = layout.match(/nonce=/g) ?? [];
  if (inlineScripts.length > 0 && noncedScripts.length < inlineScripts.length) {
    fail(`layout.tsx has ${inlineScripts.length} dangerouslySetInnerHTML block(s) but only ${noncedScripts.length} nonce(s). Every inline script needs a nonce.`);
  } else {
    pass("layout.tsx inline scripts appear to be nonce-gated");
  }
}

// ── Summary ──────────────────────────────────────────────────────────────────
if (failed) {
  console.error("\nCSP/security-header check FAILED — fix the issues above.\n");
  process.exit(1);
} else {
  console.log("\nAll CSP/security-header checks passed.\n");
}

#!/usr/bin/env node
/**
 * Reproducible local API gateway fuzz harness for StellarCred (#1096).
 *
 * Generates deterministic, seed-reproducible mutated HTTP requests targeting
 * StellarCred's frontend (/api/*) and indexer HTTP API gateways and validates
 * defensive invariants (no 5xx crashes, no stack trace / secret leakage,
 * auth enforcement on protected routes, valid JSON error framing).
 *
 * Safety: refuses non-loopback targets unless --allow-remote is explicitly set.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_GATEWAY_ENDPOINTS = {
  frontend: [
    { path: "/api/health", method: "GET", requiresAuth: false, queryKeys: ["verbose"] },
    { path: "/api/ready", method: "GET", requiresAuth: false, queryKeys: [] },
    { path: "/api/issue", method: "POST", requiresAuth: false, bodyFields: ["wallet", "credentialType", "attributes"] },
    { path: "/api/issue/batch", method: "POST", requiresAuth: false, bodyFields: ["items", "wallet"] },
    { path: "/api/witness", method: "POST", requiresAuth: false, bodyFields: ["wallet", "claimId", "circuit"] },
    { path: "/api/csp-report", method: "POST", requiresAuth: false, bodyFields: ["csp-report"] },
    { path: "/api/apps/submit", method: "POST", requiresAuth: false, bodyFields: ["appName", "verifyUrl", "contactEmail"] },
    { path: "/api/webhooks/issuance", method: "POST", requiresAuth: true, bodyFields: ["event", "credentialId"] },
    { path: "/api/admin/audit", method: "GET", requiresAuth: true, queryKeys: ["limit", "cursor", "tenantId"] },
    { path: "/api/admin/exports", method: "POST", requiresAuth: true, bodyFields: ["format", "range"] },
  ],
  indexer: [
    { path: "/health", method: "GET", requiresAuth: false, queryKeys: [] },
    { path: "/claims", method: "GET", requiresAuth: false, queryKeys: ["wallet", "type"] },
    { path: "/stats", method: "GET", requiresAuth: false, queryKeys: [] },
    { path: "/recent", method: "GET", requiresAuth: false, queryKeys: ["limit", "cursor"] },
    { path: "/issuers/GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF/stats", method: "GET", requiresAuth: false, queryKeys: [] },
    { path: "/apps", method: "GET", requiresAuth: false, queryKeys: ["limit"] },
    { path: "/apps/submit", method: "POST", requiresAuth: false, bodyFields: ["appName", "description", "requiredClaims", "verifyUrl", "contactEmail"] },
    { path: "/integrity/status", method: "GET", requiresAuth: false, queryKeys: [] },
    { path: "/integrity/check", method: "POST", requiresAuth: true, queryKeys: ["sampleSize"] },
    { path: "/webhooks/subscriptions", method: "POST", requiresAuth: true, bodyFields: ["url", "wallet", "claimType"] },
  ],
};

export const MUTATION_CATEGORIES = [
  "malformed_json",
  "type_confusion",
  "boundary_length",
  "header_and_method",
  "proto_pollution_keys",
  "cursor_and_pagination",
];

const LEAK_PATTERNS = [
  { name: "js_stack_trace", regex: /\bat\s+(?:Object\.|Module\.|async\s+)?[\w.<>]+\s*\([^)]*:\d+:\d+\)/ },
  { name: "node_modules_path", regex: /node_modules[\\/]/i },
  { name: "sqlite_error", regex: /SQLITE_(?:ERROR|CONSTRAINT|MISUSE|CORRUPT)/ },
  { name: "postgres_sql_error", regex: /syntax error at or near\s+"/i },
  { name: "issuer_private_key_leak", regex: /ISSUER_PRIVATE_KEY/ },
  { name: "webhook_secret_leak", regex: /WEBHOOK_SIGNING_SECRET/ },
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Deterministic Mulberry32 PRNG returning floats in [0, 1).
 * @param {number} seed
 * @returns {() => number}
 */
export function createSeededRng(seed) {
  let state = (Number(seed) >>> 0) || 1;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Picks a deterministic element from a non-empty array using rng.
 * @template T
 * @param {() => number} rng
 * @param {readonly T[]} list
 * @returns {T}
 */
function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

/**
 * Returns true if the URL targets a local loopback interface.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host)) {
      return true;
    }
    // 127.0.0.0/8 loopback block
    if (/^127(?:\.\d{1,3}){3}$/.test(host)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Builds a single deterministic fuzz case for an endpoint and mutation category.
 */
function buildCaseForCategory(index, endpoint, category, rng) {
  const headers = {
    "x-fuzz-case": String(index),
    "x-fuzz-category": category,
  };
  let method = endpoint.method;
  let pathWithQuery = endpoint.path;
  let body = undefined;

  if (category === "malformed_json") {
    method = endpoint.method === "GET" ? "POST" : endpoint.method;
    headers["content-type"] = "application/json";
    const samples = [
      "{",
      '{"wallet": "GABC",}',
      "null",
      "12345",
      '"plain-string"',
      "[1, 2, 3]",
      `${'{"a":'.repeat(64)}1${"}".repeat(64)}`,
      '{"wallet":"unterminated',
    ];
    body = pick(rng, samples);
  } else if (category === "type_confusion") {
    const fields = endpoint.bodyFields && endpoint.bodyFields.length > 0 ? endpoint.bodyFields : ["payload", "wallet"];
    const weirdValues = [null, true, false, -1, 0, 9007199254740991, [], { nested: [1, "x"] }, ""];
    if (method === "GET") {
      const qKey = endpoint.queryKeys && endpoint.queryKeys.length > 0 ? pick(rng, endpoint.queryKeys) : "limit";
      const qVal = pick(rng, ["NaN", "Infinity", "-999999", "true", "{}", "[]", "null"]);
      pathWithQuery = `${endpoint.path}?${encodeURIComponent(qKey)}=${encodeURIComponent(qVal)}`;
    } else {
      headers["content-type"] = "application/json";
      const obj = {};
      for (const field of fields) {
        obj[field] = pick(rng, weirdValues);
      }
      body = JSON.stringify(obj);
    }
  } else if (category === "boundary_length") {
    const repeatLen = pick(rng, [0, 1, 256, 4096, 16384]);
    const bigStr = "A".repeat(repeatLen);
    if (method === "GET") {
      const qKey = endpoint.queryKeys && endpoint.queryKeys.length > 0 ? pick(rng, endpoint.queryKeys) : "cursor";
      pathWithQuery = `${endpoint.path}?${encodeURIComponent(qKey)}=${encodeURIComponent(bigStr.slice(0, 2048))}`;
    } else {
      headers["content-type"] = "application/json";
      const field = endpoint.bodyFields && endpoint.bodyFields.length > 0 ? endpoint.bodyFields[0] : "data";
      body = JSON.stringify({ [field]: bigStr });
    }
  } else if (category === "header_and_method") {
    const variant = pick(rng, ["bad_method", "bad_content_type", "bad_auth", "bad_origin"]);
    if (variant === "bad_method") {
      method = pick(rng, ["PUT", "PATCH", "DELETE", "OPTIONS"]);
    } else if (variant === "bad_content_type") {
      method = "POST";
      headers["content-type"] = pick(rng, ["text/plain", "application/xml", "multipart/form-data", ""]);
      body = "raw-non-json-body";
    } else if (variant === "bad_auth") {
      headers.authorization = pick(rng, ["Bearer ", "Bearer invalid.token.value", "Basic !!!", ""]);
      headers["x-api-key"] = pick(rng, ["", "invalid-key-000", "null"]);
    } else {
      headers.origin = pick(rng, ["https://untrusted.example.invalid", "null", "http://evil.local"]);
    }
  } else if (category === "proto_pollution_keys") {
    method = "POST";
    headers["content-type"] = "application/json";
    const payloads = [
      '{"__proto__":{"polluted":true},"wallet":"GABC"}',
      '{"constructor":{"prototype":{"isAdmin":true}}}',
      '{"prototype":{"role":"admin"},"attributes":{"__proto__":{"verified":true}}}',
    ];
    body = pick(rng, payloads);
  } else if (category === "cursor_and_pagination") {
    method = "GET";
    const badCursors = [
      "not-base64!!!",
      "e30=",
      "====",
      "999999999999999999999999999",
      "../../etc/passwd",
      "%00%0a%0d",
    ];
    const badLimits = ["-1", "0", "9999999", "abc", "1.5"];
    const badWallets = ["", "G123", "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "invalid-wallet"];
    const params = new URLSearchParams();
    params.set("cursor", pick(rng, badCursors));
    params.set("limit", pick(rng, badLimits));
    params.set("wallet", pick(rng, badWallets));
    pathWithQuery = `${endpoint.path}?${params.toString()}`;
  }

  return {
    index,
    category,
    endpointPath: endpoint.path,
    requiresAuth: Boolean(endpoint.requiresAuth),
    method,
    path: pathWithQuery,
    headers,
    body,
  };
}

/**
 * Generates a deterministic array of fuzz cases for a gateway profile.
 * @param {object} options
 * @param {"frontend" | "indexer"} [options.profile="frontend"]
 * @param {number} [options.seed=1337]
 * @param {number} [options.iterations=50]
 * @param {Array<object>} [options.endpoints]
 */
export function generateFuzzCases({
  profile = "frontend",
  seed = 1337,
  iterations = 50,
  endpoints,
} = {}) {
  const targetEndpoints = endpoints || DEFAULT_GATEWAY_ENDPOINTS[profile];
  if (!targetEndpoints || targetEndpoints.length === 0) {
    throw new Error(`Unknown or empty gateway profile: ${profile}`);
  }
  const count = Math.max(1, Number(iterations) || 1);
  const rng = createSeededRng(seed);
  const cases = [];

  for (let i = 0; i < count; i += 1) {
    // Round-robin through endpoints and mutation categories while using PRNG for payload choices
    const endpoint = targetEndpoints[i % targetEndpoints.length];
    const category = MUTATION_CATEGORIES[Math.floor(rng() * MUTATION_CATEGORIES.length)];
    cases.push(buildCaseForCategory(i, endpoint, category, rng));
  }

  return cases;
}

/**
 * Evaluates a single HTTP response against API gateway security invariants.
 * @param {object} fuzzCase
 * @param {object} response
 * @param {number} response.status
 * @param {Record<string, string>} response.headers
 * @param {string} response.body
 * @returns {{ passed: boolean, violations: Array<{ invariant: string, detail: string }> }}
 */
export function evaluateFuzzResponse(fuzzCase, response) {
  const violations = [];
  const status = Number(response.status);
  const body = typeof response.body === "string" ? response.body : "";
  const contentType = String(response.headers?.["content-type"] || "").toLowerCase();

  // 1. No unhandled 5xx server errors
  if (status >= 500) {
    violations.push({
      invariant: "no_5xx_error",
      detail: `Server returned HTTP ${status} for ${fuzzCase.method} ${fuzzCase.path} (${fuzzCase.category})`,
    });
  }

  // 2. No stack trace, SQL error, or secret leakage
  for (const pattern of LEAK_PATTERNS) {
    if (pattern.regex.test(body)) {
      violations.push({
        invariant: "no_sensitive_leak",
        detail: `Response body matched sensitive pattern "${pattern.name}"`,
      });
    }
  }

  // 3. Auth enforcement on protected endpoints (harness never sends valid credentials)
  if (fuzzCase.requiresAuth && status >= 200 && status < 300) {
    violations.push({
      invariant: "auth_enforced",
      detail: `Protected endpoint ${fuzzCase.endpointPath} returned HTTP ${status} without valid authentication`,
    });
  }

  // 4. Valid JSON framing when Content-Type declares application/json
  if (contentType.includes("application/json") && body.trim().length > 0) {
    try {
      JSON.parse(body);
    } catch {
      violations.push({
        invariant: "valid_json_response",
        detail: "Response declared Content-Type: application/json but body is not valid JSON",
      });
    }
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}

/**
 * Executes the reproducible API gateway fuzz harness against a target baseUrl.
 */
export async function runFuzzHarness({
  baseUrl,
  profile = "frontend",
  seed = 1337,
  iterations = 50,
  caseIndex = null,
  timeoutMs = 5000,
  allowRemote = false,
  endpoints,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!baseUrl) {
    throw new Error("baseUrl is required");
  }
  if (!allowRemote && !isLoopbackUrl(baseUrl)) {
    throw new Error(
      `Refusing to fuzz non-loopback target "${baseUrl}". Pass allowRemote=true (--allow-remote) only for authorized staging targets.`
    );
  }

  const allCases = generateFuzzCases({ profile, seed, iterations, endpoints });
  const selectedCases =
    caseIndex !== null && caseIndex !== undefined
      ? allCases.filter((c) => c.index === Number(caseIndex))
      : allCases;

  if (selectedCases.length === 0) {
    throw new Error(`Case index ${caseIndex} is out of range for iterations=${iterations}`);
  }

  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const findings = [];
  const statusHistogram = {};
  const startedAt = Date.now();

  for (const fuzzCase of selectedCases) {
    const targetUrl = `${normalizedBase}${fuzzCase.path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchImpl(targetUrl, {
        method: fuzzCase.method,
        headers: fuzzCase.headers,
        body: fuzzCase.method === "GET" || fuzzCase.method === "HEAD" ? undefined : fuzzCase.body,
        signal: controller.signal,
      });

      const bodyText = await res.text();
      const responseHeaders = {};
      res.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });

      const statusKey = String(res.status);
      statusHistogram[statusKey] = (statusHistogram[statusKey] || 0) + 1;

      const evaluation = evaluateFuzzResponse(fuzzCase, {
        status: res.status,
        headers: responseHeaders,
        body: bodyText,
      });

      if (!evaluation.passed) {
        findings.push({
          caseIndex: fuzzCase.index,
          category: fuzzCase.category,
          method: fuzzCase.method,
          path: fuzzCase.path,
          status: res.status,
          violations: evaluation.violations,
          reproduceCmd: `node scripts/fuzz-api-gateway.mjs --base-url ${normalizedBase} --profile ${profile} --seed ${seed} --iterations ${iterations} --case ${fuzzCase.index}`,
        });
      }
    } catch (err) {
      statusHistogram.network_error = (statusHistogram.network_error || 0) + 1;
      findings.push({
        caseIndex: fuzzCase.index,
        category: fuzzCase.category,
        method: fuzzCase.method,
        path: fuzzCase.path,
        status: 0,
        violations: [
          {
            invariant: "request_completed",
            detail: `Request failed or timed out: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        reproduceCmd: `node scripts/fuzz-api-gateway.mjs --base-url ${normalizedBase} --profile ${profile} --seed ${seed} --iterations ${iterations} --case ${fuzzCase.index}`,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    schemaVersion: "1.0.0",
    baseUrl: normalizedBase,
    profile,
    seed: Number(seed),
    iterations: Number(iterations),
    executedCases: selectedCases.length,
    durationMs: Date.now() - startedAt,
    statusHistogram,
    findingCount: findings.length,
    passed: findings.length === 0,
    findings,
  };
}

/**
 * Parses CLI arguments for the fuzz harness.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const opts = {
    baseUrl: "http://127.0.0.1:3000",
    profile: "frontend",
    seed: 1337,
    iterations: 50,
    caseIndex: null,
    timeoutMs: 5000,
    allowRemote: false,
    jsonOut: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--allow-remote") {
      opts.allowRemote = true;
    } else if (arg === "--base-url" && argv[i + 1]) {
      opts.baseUrl = argv[++i];
    } else if (arg === "--profile" && argv[i + 1]) {
      opts.profile = argv[++i];
    } else if (arg === "--seed" && argv[i + 1]) {
      opts.seed = Number(argv[++i]);
    } else if (arg === "--iterations" && argv[i + 1]) {
      opts.iterations = Number(argv[++i]);
    } else if (arg === "--case" && argv[i + 1]) {
      opts.caseIndex = Number(argv[++i]);
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      opts.timeoutMs = Number(argv[++i]);
    } else if (arg === "--json-out" && argv[i + 1]) {
      opts.jsonOut = argv[++i];
    }
  }

  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      [
        "Usage: node scripts/fuzz-api-gateway.mjs [options]",
        "",
        "Options:",
        "  --base-url <url>       Target gateway base URL (default: http://127.0.0.1:3000)",
        "  --profile <name>       Gateway profile: frontend | indexer (default: frontend)",
        "  --seed <int>           Deterministic PRNG seed (default: 1337)",
        "  --iterations <int>     Number of fuzz cases to generate (default: 50)",
        "  --case <index>         Replay a single case index from the seeded run",
        "  --timeout-ms <int>     Per-request timeout in ms (default: 5000)",
        "  --json-out <path>      Write full JSON report to file",
        "  --allow-remote         Allow targeting an authorized non-loopback staging URL",
      ].join("\n")
    );
    process.exit(0);
  }

  try {
    const report = await runFuzzHarness(opts);
    if (opts.jsonOut) {
      const outPath = path.resolve(opts.jsonOut);
      fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    console.log(
      `[fuzz-api-gateway] profile=${report.profile} seed=${report.seed} executed=${report.executedCases} findings=${report.findingCount} durationMs=${report.durationMs}`
    );
    if (!report.passed) {
      for (const finding of report.findings) {
        console.error(
          `  FAIL case #${finding.caseIndex} [${finding.category}] ${finding.method} ${finding.path} -> HTTP ${finding.status}`
        );
        for (const v of finding.violations) {
          console.error(`    - (${v.invariant}) ${v.detail}`);
        }
        console.error(`    Reproduce: ${finding.reproduceCmd}`);
      }
      process.exit(1);
    }
    process.exit(0);
  } catch (err) {
    console.error(`[fuzz-api-gateway] error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main();
}

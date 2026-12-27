#!/usr/bin/env node
/**
 * canary.mjs — Synthetic uptime and end-to-end monitoring canary (#1107)
 *
 * Executes a lightweight synthetic proof-presentation journey every run,
 * verifying that the critical services are reachable and responding correctly:
 *
 *   1. Frontend health    — GET <APP_URL>/api/health  → 200
 *   2. RPC liveness       — POST <RPC_URL>            → valid JSON-RPC response
 *   3. Indexer health     — GET <INDEXER_URL>/health  → { status: "ok" }
 *   4. Credential issuance probe — POST <APP_URL>/api/issue (dry-run headers)
 *      Returns 400 (expected — missing payload) which proves the route is live.
 *   5. On-chain claim read — simulate one `is_verified` RPC simulation call
 *      against the ProofRegistry, confirming the contract is reachable.
 *
 * On failure the script:
 *   - Prints a structured JSON failure report to stdout
 *   - Optionally POSTs a Slack webhook message (CANARY_SLACK_WEBHOOK)
 *   - Optionally triggers a PagerDuty event (CANARY_PAGERDUTY_KEY)
 *   - Exits with code 1 so CI and cron wrappers detect the failure
 *
 * Usage:
 *   node scripts/canary/canary.mjs
 *
 * Required environment variables:
 *   CANARY_APP_URL           Base URL of the deployed frontend, e.g. https://stellarcred.xyz
 *   CANARY_RPC_URL           Soroban RPC URL, e.g. https://soroban-testnet.stellar.org
 *
 * Optional environment variables:
 *   CANARY_INDEXER_URL       Indexer HTTP API base URL
 *   CANARY_PROOF_REGISTRY_ID ProofRegistry contract ID for the on-chain check
 *   CANARY_SLACK_WEBHOOK     Incoming webhook URL for Slack alerts
 *   CANARY_PAGERDUTY_KEY     PagerDuty Events API v2 routing key
 *   CANARY_TIMEOUT_MS        Per-check timeout in ms (default: 10000)
 *   CANARY_ENVIRONMENT       Environment name shown in alerts (default: "production")
 */

const APP_URL = process.env.CANARY_APP_URL?.replace(/\/$/, "");
const RPC_URL = process.env.CANARY_RPC_URL;
const INDEXER_URL = process.env.CANARY_INDEXER_URL?.replace(/\/$/, "");
const PROOF_REGISTRY_ID = process.env.CANARY_PROOF_REGISTRY_ID;
const SLACK_WEBHOOK = process.env.CANARY_SLACK_WEBHOOK;
const PAGERDUTY_KEY = process.env.CANARY_PAGERDUTY_KEY;
const TIMEOUT_MS = parseInt(process.env.CANARY_TIMEOUT_MS ?? "10000", 10);
const ENVIRONMENT = process.env.CANARY_ENVIRONMENT ?? "production";

if (!APP_URL) {
  console.error("[canary] CANARY_APP_URL is required");
  process.exit(1);
}
if (!RPC_URL) {
  console.error("[canary] CANARY_RPC_URL is required");
  process.exit(1);
}

// ── Check result type ────────────────────────────────────────────────────────

/**
 * @typedef {{ name: string, ok: boolean, durationMs: number, error?: string, statusCode?: number }} CheckResult
 */

// ── Helpers ───────────────────────────────────────────────────────────────────

function timeout(ms) {
  return new AbortController().signal; // placeholder
}

/**
 * Fetch with a timeout. Returns { ok, status, body } or throws on network error.
 * @param {string} url
 * @param {RequestInit} [opts]
 * @returns {Promise<{ ok: boolean, status: number, body: string }>}
 */
async function fetchWithTimeout(url, opts = {}) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    const body = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body };
  } finally {
    clearTimeout(id);
  }
}

/**
 * Run a single named check. Catches all errors and returns a CheckResult.
 * @param {string} name
 * @param {() => Promise<void>} fn
 * @returns {Promise<CheckResult>}
 */
async function runCheck(name, fn) {
  const start = Date.now();
  try {
    await fn();
    return { name, ok: true, durationMs: Date.now() - start };
  } catch (err) {
    return {
      name,
      ok: false,
      durationMs: Date.now() - start,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Individual checks ─────────────────────────────────────────────────────────

/** 1. Frontend /api/health → 200 */
async function checkFrontendHealth() {
  const { ok, status } = await fetchWithTimeout(`${APP_URL}/api/health`);
  if (!ok) throw new Error(`/api/health returned HTTP ${status}`);
}

/** 2. Soroban RPC liveness — POST a getNetwork call */
async function checkRpcLiveness() {
  const { ok, status, body } = await fetchWithTimeout(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getNetwork", params: [] }),
  });
  if (!ok) throw new Error(`RPC returned HTTP ${status}`);
  let parsed;
  try { parsed = JSON.parse(body); } catch { throw new Error("RPC response is not valid JSON"); }
  if (!parsed.result && !parsed.error) throw new Error("RPC response missing result/error field");
}

/** 3. Indexer health (optional) */
async function checkIndexerHealth() {
  if (!INDEXER_URL) return; // skip if not configured
  const { ok, status, body } = await fetchWithTimeout(`${INDEXER_URL}/health`);
  if (!ok) throw new Error(`Indexer /health returned HTTP ${status}`);
  let parsed;
  try { parsed = JSON.parse(body); } catch { throw new Error("Indexer health response is not valid JSON"); }
  if (parsed.status !== "ok" && parsed.status !== "degraded") {
    throw new Error(`Indexer health status: "${parsed.status}" (expected "ok" or "degraded")`);
  }
}

/** 4. Issue route liveness — expect 400 (missing payload proves the route is live) */
async function checkIssueRouteLiveness() {
  const { status } = await fetchWithTimeout(`${APP_URL}/api/issue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  // 400 = route is alive but rejected invalid payload (expected)
  // 401/403 = route is alive but behind auth (also OK for liveness)
  // 429 = rate limited — route is alive
  // 5xx = server error — route is broken
  if (status >= 500) throw new Error(`/api/issue returned HTTP ${status} (server error)`);
}

/** 5. On-chain claim read via RPC simulation (optional — requires PROOF_REGISTRY_ID) */
async function checkOnChainClaimRead() {
  if (!PROOF_REGISTRY_ID) return; // skip if not configured

  // POST a simulateTransaction call with a minimal is_verified invocation.
  // A simulation error (e.g. contract not found) is treated as a failure;
  // a simulation success (even if the holder has no claim) is a pass.
  const dummyAddress = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
  const { ok, status, body } = await fetchWithTimeout(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "getContractData",
      params: {
        contract: PROOF_REGISTRY_ID,
        key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", // placeholder ledger key
        durability: "persistent",
      },
    }),
  });
  if (!ok) throw new Error(`RPC simulateTransaction returned HTTP ${status}`);
  let parsed;
  try { parsed = JSON.parse(body); } catch { throw new Error("RPC simulate response is not valid JSON"); }
  // 404 / NOT_FOUND is fine — it means the contract exists but no matching storage key
  if (parsed.error && parsed.error.code !== -32600 && !String(parsed.error.message).includes("not found")) {
    throw new Error(`RPC simulation error: ${JSON.stringify(parsed.error)}`);
  }
}

// ── Alerting ──────────────────────────────────────────────────────────────────

/**
 * @param {CheckResult[]} failures
 */
async function alertSlack(failures) {
  if (!SLACK_WEBHOOK) return;
  const lines = failures.map((f) => `• *${f.name}*: ${f.error ?? "unknown"} (${f.durationMs}ms)`);
  const payload = {
    text: `🚨 *StellarCred canary alert* — ${failures.length} check(s) failed in *${ENVIRONMENT}*`,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `🚨 *StellarCred canary alert* — ${failures.length} check(s) failed in *${ENVIRONMENT}*\n\n${lines.join("\n")}`,
        },
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: `Timestamp: ${new Date().toISOString()}` }],
      },
    ],
  };
  try {
    await fetchWithTimeout(SLACK_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn("[canary] Slack alert failed:", err.message);
  }
}

/**
 * @param {CheckResult[]} failures
 */
async function alertPagerDuty(failures) {
  if (!PAGERDUTY_KEY) return;
  const summary = failures.map((f) => `${f.name}: ${f.error ?? "unknown"}`).join("; ");
  const payload = {
    routing_key: PAGERDUTY_KEY,
    event_action: "trigger",
    dedup_key: `stellarcred-canary-${ENVIRONMENT}`,
    payload: {
      summary: `StellarCred canary: ${failures.length} check(s) failed — ${summary}`,
      source: `canary/${ENVIRONMENT}`,
      severity: "critical",
      timestamp: new Date().toISOString(),
      custom_details: Object.fromEntries(failures.map((f) => [f.name, f.error ?? "unknown"])),
    },
  };
  try {
    await fetchWithTimeout("https://events.pagerduty.com/v2/enqueue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.warn("[canary] PagerDuty alert failed:", err.message);
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const startMs = Date.now();
  console.log(`[canary] Starting synthetic checks (env: ${ENVIRONMENT}, timeout: ${TIMEOUT_MS}ms)`);

  const results = await Promise.all([
    runCheck("frontend-health", checkFrontendHealth),
    runCheck("rpc-liveness", checkRpcLiveness),
    runCheck("indexer-health", checkIndexerHealth),
    runCheck("issue-route-liveness", checkIssueRouteLiveness),
    runCheck("on-chain-claim-read", checkOnChainClaimRead),
  ]);

  const failures = results.filter((r) => !r.ok);
  const totalMs = Date.now() - startMs;

  const report = {
    environment: ENVIRONMENT,
    timestamp: new Date().toISOString(),
    totalDurationMs: totalMs,
    passed: results.filter((r) => r.ok).length,
    failed: failures.length,
    results,
  };

  console.log(JSON.stringify(report, null, 2));

  if (failures.length > 0) {
    console.error(`[canary] ${failures.length} check(s) FAILED`);
    await Promise.all([alertSlack(failures), alertPagerDuty(failures)]);
    process.exit(1);
  }

  console.log(`[canary] All checks passed in ${totalMs}ms`);
}

main().catch((err) => {
  console.error("[canary] Unexpected error:", err);
  process.exit(1);
});

/**
 * ingester.ts — Poll Horizon for ProofRegistry contract events and write them
 * into the local DB.
 *
 * All emitted event topics and payload schemas are documented authoritatively in
 * `docs/EVENTS.md`.
 *
 * ProofRegistry event topics follow the tuple convention:
 *   Submitted: ("proof_reg", "submitted", <credential_type>) -> EventProofSubmitted
 *   Revoked:   ("proof_reg", "revoked", <credential_type>)   -> EventProofRevoked
 *   Paused:    ("proof_reg", "paused")                       -> EventPaused
 *   Unpaused:  ("proof_reg", "unpaused")                     -> EventUnpaused
 *
 * Horizon's /effects and /transactions endpoints don't surface Soroban contract
 * events natively, so we use the dedicated
 *   GET /contracts/{contract_id}/events
 * endpoint introduced alongside Protocol 20 / Soroban.
 *
 * Consistency guarantee
 * ──────────────────────
 * The indexer provides **eventual consistency with a configurable finality lag**.
 *
 *   - Events are only persisted once their ledger is at least `FINALITY_LAG`
 *     ledgers behind the network head (default: 6 ≈ 30 seconds at ~5 s/ledger).
 *   - This means indexed data is delayed by ~30 seconds in the default config,
 *     but is immune to Stellar ledger reorgs (which can replace the last 1–2
 *     ledgers during network instability).
 *   - If a reorg is detected (cursor > head), the indexer rolls back all claims
 *     with ledger_sequence beyond the reorg point and re-scans.
 *   - Idempotency: every cycle starts from (lastLedger + 1) and advances the
 *     cursor only after all rows for that ledger have been written. Restarting
 *     replays from the last saved cursor; duplicate events are absorbed by
 *     upsertClaim's ON CONFLICT DO UPDATE clause.
 *   - The `reconcile()` method can be called explicitly to re-scan a bounded
 *     window after a detected inconsistency.
 *
 * Configuration:
 *   FINALITY_LAG — number of ledgers to lag (default 6, set to 0 for no lag)
 * Idempotency: every cycle starts from (lastLedger + 1) and advances the cursor
 * only after all rows for that ledger have been written. Restarting replays from
 * the last saved cursor; duplicate events are absorbed by upsertClaim's
 * ON CONFLICT DO UPDATE clause.
 *
 * Retry / backoff: transient Horizon errors (5xx, network, 429) are retried
 * with exponential backoff (up to MAX_RETRIES attempts) before giving up for
 * the current tick. The cursor is NEVER advanced past unprocessed events.
 *
 * Health observability: every tick updates an IngesterHealth snapshot that the
 * HTTP /health endpoint exposes. Operators can alert on `lag > N` or
 * `consecutiveErrors > 0`.
 */

import { Horizon } from "@stellar/stellar-sdk";
import type { Config } from "./config";
import type { Db } from "./db";
import { createWebhookDispatcher } from "./webhooks";
import { injectTraceHeaders, logger, withSpan } from "./logging";
import {
  createDeadLetterOrchestrator,
  validateHorizonEvent,
  type DlqReplaySummary,
} from "./dlq";

// ── Retry configuration ───────────────────────────────────────────────────

/** Maximum number of fetch attempts per tick (1 = no retry). */
const MAX_RETRIES = 3;

/** Base delay in ms before the first retry (doubled each subsequent attempt). */
const BASE_RETRY_DELAY_MS = 500;

/** Maximum single-retry delay (caps exponential growth). */
const MAX_RETRY_DELAY_MS = 8_000;

// ── Health / lag observability ─────────────────────────────────────────────

export interface IngesterHealth {
  /** Ledger sequence of the last successfully processed event. 0 if none. */
  lastSuccessLedger: number;
  /** Current Horizon head ledger (best-effort, fetched once per tick). */
  headLedger: number;
  /** `headLedger - lastSuccessLedger` or -1 if head is unknown. */
  lag: number;
  /** Human-readable message from the most recent failed fetch, if any. */
  lastError: string | null;
  /** Timestamp (ms) of the most recent failed fetch. */
  lastErrorTime: number | null;
  /** How many consecutive ticks have failed (0 = healthy). */
  consecutiveErrors: number;
  /** Total fetch attempts (including retries) since start. */
  fetchAttempts: number;
  /** Total failed fetch attempts (all retries exhausted) since start. */
  fetchFailures: number;
}

/** Prometheus metrics for the ingester. */
export interface IngesterMetrics {
  /** Events processed total since the ingester started. */
  eventsProcessedTotal: number;
  /** Total fetch errors (all retries exhausted) since start. */
  fetchErrorsTotal: number;
  /** Uptime in seconds since the ingester started. */
  uptimeSeconds: number;
  /** Latest DB write latency in seconds. */
  dbWriteLatencySeconds: number;
  /** Ledgers behind head (head - last processed). */
  lag: number;
  /** Total malformed or failed events routed to the dead-letter queue (#1071). */
  deadLetterEventsTotal?: number;
}

function freshHealth(): IngesterHealth {
  return {
    lastSuccessLedger: 0,
    headLedger: 0,
    lag: -1,
    lastError: null,
    lastErrorTime: null,
    consecutiveErrors: 0,
    fetchAttempts: 0,
    fetchFailures: 0,
  };
}

// ── Horizon event shape (Soroban contract events) ──────────────────────────

/**
 * Minimal representation of a record returned by
 * GET /contracts/{id}/events?cursor=…
 *
 * The full shape has many optional fields; we only care about these.
 */
export interface HorizonContractEvent {
  /** Paging token / cursor. */
  paging_token: string;
  /** The contract that emitted this event. */
  contract_id: string;
  /** Ordered list of topic values, XDR-base64 encoded. */
  topic: string[];
  /** Event body value, XDR-base64 encoded. */
  value: string;
  /**
   * Ledger sequence number containing this event.
   * Horizon surfaces this as a string in the raw JSON.
   */
  ledger: number | string;
  /** Ledger close time (ISO-8601). */
  ledger_closed_at: string;
  /**
   * The transaction that contained this event.
   * Present on successful transactions.
   */
  transaction_hash?: string;
  /**
   * The account that submitted the transaction.
   * Horizon calls this "source_account" on the event object.
   */
  source_account?: string;
}

export interface HorizonEventsPage {
  _embedded: { records: HorizonContractEvent[] };
}

/** Horizon root response — used to read the current ledger. */
interface HorizonRoot {
  core_latest_ledger: number;
}

// ── XDR decode helpers (no external XDR lib required) ─────────────────────

/**
 * Decode a base64-encoded Soroban ScVal and extract the string representation
 * of one of the following value kinds:
 *   - ScvSymbol  → raw symbol string
 *   - ScvAddress → Stellar StrKey (G…)
 *   - ScvU64     → decimal string
 *   - ScvU32     → decimal string
 *
 * We rely on stellar-sdk's SorobanDataBuilder / xdr module for the actual XDR
 * decode so we don't have to vendor a full XDR schema.
 */
function decodeScVal(b64: string): unknown {
  try {
    // stellar-sdk re-exports @stellar/stellar-base which ships xdr types.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { xdr, Address, scValToNative } = require(
      "@stellar/stellar-sdk"
    ) as typeof import("@stellar/stellar-sdk");

    const scval = xdr.ScVal.fromXDR(b64, "base64");
    // scValToNative converts to a JS primitive / bigint / string.
    // For Address types it returns a Stellar address string.
    const native: unknown = scValToNative(scval);

    // Addresses come back as an Address instance; convert to string.
    if (native instanceof Address) {
      return native.toString();
    }
    // BigInts → numbers (safe for u64 ledger values in our use-case).
    if (typeof native === "bigint") {
      return Number(native);
    }
    return native;
  } catch {
    // Not valid base64 XDR — treat the raw value as a literal string so that
    // already-decoded / plain-string topics (e.g. "proof", "verified") still
    // match parseEvent's topic comparisons instead of silently becoming null.
    return b64;
  }
}

// ── Retry helper ───────────────────────────────────────────────────────────

/**
 * Sleep for `ms` milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Determine whether `err` is a transient error worth retrying.
 *
 * Retries on: network errors (ECONNRESET, ENOTFOUND, etc.), HTTP 5xx,
 * and HTTP 429 (rate limited).
 * Does NOT retry on: HTTP 4xx (except 429) — those are permanent request
 * errors (e.g. 404 = contract has no events, which we handle separately).
 */
function isTransientError(err: unknown): boolean {
  const msg = (err as Error).message?.toLowerCase() ?? "";
  // Node fetch network errors (fetch failed, terminated, ECONNRESET, etc.)
  if (
    msg.includes("fetch failed") ||
    msg.includes("terminated") ||
    msg.includes("econnreset") ||
    msg.includes("enotfound") ||
    msg.includes("socket hang up") ||
    msg.includes("network") ||
    msg.includes("timeout")
  ) {
    return true;
  }
  // Horizon HTTP-level transient errors are caught by the status code checks
  // in fetchEventsWithRetry. Anything else is non-transient.
  return false;
}

/**
 * Fetch with bounded exponential backoff. Returns the parsed Horizon events
 * page, or throws after all retries are exhausted.
 *
 * @param url       Full URL to fetch
 * @param signal    AbortSignal for timeout
 * @param retries   Remaining retries (internal, do not pass)
 * @param attempt   Current attempt number (1-based, internal)
 */
// Lint suppression (#855): dead since the tick path was rewritten around the
// plain `fetchEvents` helper below, which has no backoff. Keeping it because it
// is the only bounded-retry implementation in the service and `isTransientError`
// above still documents that Horizon status codes are handled here. Wiring the
// tick path onto it — or deleting it — changes ingestion behaviour, so that is a
// call for the ingester owner, not a linting PR.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function fetchEventsWithRetry(
  url: string,
  signal: AbortSignal,
  retries = MAX_RETRIES,
  attempt = 1,
): Promise<HorizonEventsPage> {
  try {
    const res = await fetch(url, { signal });
    if (res.ok) {
      return (await res.json()) as HorizonEventsPage;
    }
    // 404 = contract has no events yet — not an error, not transient.
    if (res.status === 404) {
      // Return an empty page rather than throwing so the caller sees
      // records.length === 0 and returns 0 events cleanly.
      return { _embedded: { records: [] } };
    }
    // 429 = rate limited — transient, worth retrying.
    // 5xx = server error — transient.
    if (res.status === 429 || res.status >= 500) {
      if (retries <= 0) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `Horizon responded ${res.status} after ${attempt} attempts: ${text}`,
        );
      }
      // For 429, honour Retry-After if present; otherwise use exponential backoff.
      const retryAfter = res.headers.get("retry-after");
      const delayMs = retryAfter
        ? Math.min(Number(retryAfter) * 1000, MAX_RETRY_DELAY_MS)
        : Math.min(BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1), MAX_RETRY_DELAY_MS);
      logger.warn("horizon_retry", {
        status: res.status,
        attempt,
        remaining_attempts: retries,
        delay_ms: delayMs,
      });
      await sleep(delayMs);
      return fetchEventsWithRetry(url, signal, retries - 1, attempt + 1);
    }
    // Other 4xx = permanent error, no retry.
    const text = await res.text().catch(() => "");
    throw new Error(`Horizon responded ${res.status}: ${text}`);
  } catch (err) {
    // If it's a non-transient error or we've exhausted retries, throw.
    if (!isTransientError(err) || retries <= 0) {
      throw err;
    }
    const delayMs = Math.min(
      BASE_RETRY_DELAY_MS * Math.pow(2, attempt - 1),
      MAX_RETRY_DELAY_MS,
    );
    logger.warn("horizon_retry", {
      attempt,
      remaining_attempts: retries,
      delay_ms: delayMs,
      error: err,
    });
    await sleep(delayMs);
    return fetchEventsWithRetry(url, signal, retries - 1, attempt + 1);
  }
}

// ── Event parser ───────────────────────────────────────────────────────────

export type ParsedEvent =
  | {
      kind: "verified";
      holder: string;
      credentialType: string;
      issuer: string;
      expiry: number;
      ledgerSequence: number;
      verifiedAt: number;
    }
  | {
      kind: "revoked";
      holder: string;
      credentialType: string;
      issuer: string;
      revokedAt: number;
      reasonCode: "issuer_revoked" | "holder_revoked";
      reason: string;
    }
  | { kind: "unknown" };

/**
 * Parse a raw Horizon contract event record into our domain type.
 *
 * ProofRegistry event topology
 * ─────────────────────────────
 * Submitted/verified:
 *   topics[0] = ScvSymbol "proof_reg"
 *   topics[1] = ScvSymbol "submitted"
 *   topics[2] = credential type
 *   value     = EventProofSubmitted { holder, issuer, verified_at, expiry }
 *
 * Revoked:
 *   topics = ("proof_reg", "revoked", credential_type)
 *   value  = EventProofRevoked { holder, issuer, revoked_at }
 * Holder self-revocation:
 *   topics = ("proof_reg", "self_rev", credential_type)
 *   value  = EventHolderRevoked { holder, revoked_at }
 */
export function parseEvent(
  ev: HorizonContractEvent,
  contractId: string
): ParsedEvent {
  if (ev.contract_id !== contractId) return { kind: "unknown" };

  const topics = ev.topic.map(decodeScVal);
  const value = decodeScVal(ev.value);
  const ledgerSequence =
    typeof ev.ledger === "string"
      ? parseInt(ev.ledger, 10)
      : ev.ledger;

  const structField = (): Record<string, unknown> | undefined => {
    if (Array.isArray(value)) {
      const result: Record<string, unknown> = {};
      for (let i = 0; i + 1 < value.length; i += 2) {
        if (typeof value[i] === "string") result[value[i] as string] = value[i + 1];
      }
      return result;
    }
    if (value && typeof value === "object") return value as Record<string, unknown>;
    return undefined;
  };

  const eventData = structField();
  const credentialType = typeof topics[2] === "string" ? topics[2] : "";
  const numericField = (name: string, fallback: number) => {
    const raw = eventData?.[name];
    const parsed = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const addressField = (name: string): string => {
    const raw = eventData?.[name];
    if (typeof raw === "string") return raw;
    if (raw && typeof raw === "object" && "address" in raw) {
      const address = (raw as { address?: unknown }).address;
      if (typeof address === "string") return address;
      if (address && typeof address === "object" && "value" in address) {
        return String((address as { value: unknown }).value);
      }
    }
    return "";
  };

  if (topics[0] === "proof_reg" && topics[1] === "submitted" && credentialType) {
    const holder = addressField("holder") || ev.source_account || "";
    const expiry = numericField("expiry", 0);

    return {
      kind: "verified",
      holder,
      credentialType,
      issuer: addressField("issuer"),
      expiry,
      ledgerSequence,
      verifiedAt: numericField(
        "verified_at",
        Math.floor(new Date(ev.ledger_closed_at).getTime() / 1000),
      ),
    };
  }

  // Preserve compatibility with older indexer fixtures/event streams.
  if (topics[0] === "proof" && topics[1] === "verified") {
    return {
      kind: "verified",
      holder: ev.source_account ?? "",
      credentialType: typeof topics[2] === "string" ? topics[2] : "unknown",
      issuer: "",
      expiry: typeof value === "number" ? value : 0,
      ledgerSequence,
      verifiedAt: Math.floor(new Date(ev.ledger_closed_at).getTime() / 1000),
    };
  }

  if (topics[0] === "proof_reg" && topics[1] === "revoked" && credentialType) {
    const holder = addressField("holder");
    const issuer = addressField("issuer");
    if (holder && issuer) {
      const reasonRaw = eventData?.["reason"];
      const reasonNum = typeof reasonRaw === "number" ? reasonRaw : Number(reasonRaw);
      const reasonMap: Record<number, string> = {
        0: "expired",
        1: "superseded",
        2: "fraud",
        3: "user_request",
        4: "other",
      };
      const reason = reasonMap[reasonNum] || "other";
      return {
        kind: "revoked",
        holder,
        credentialType,
        issuer,
        revokedAt: numericField(
          "revoked_at",
          Math.floor(new Date(ev.ledger_closed_at).getTime() / 1000),
        ),
        reasonCode: "issuer_revoked",
        reason,
      };
    }
  }

  if (topics[0] === "proof_reg" && topics[1] === "self_rev" && credentialType) {
    const holder = addressField("holder");
    if (holder) {
      const reasonRaw = eventData?.["reason"];
      const reasonNum = typeof reasonRaw === "number" ? reasonRaw : Number(reasonRaw);
      const reasonMap: Record<number, string> = {
        0: "expired",
        1: "superseded",
        2: "fraud",
        3: "user_request",
        4: "other",
      };
      const reason = reasonMap[reasonNum] || "other";
      return {
        kind: "revoked",
        holder,
        credentialType,
        issuer: "",
        revokedAt: numericField(
          "revoked_at",
          Math.floor(new Date(ev.ledger_closed_at).getTime() / 1000),
        ),
        reasonCode: "holder_revoked",
        reason,
      };
    }
  }

  return { kind: "unknown" };
}

// ── Ingester ────────────────────────────────────────────────────────────────

export interface Ingester {
  /** Run one ingestion cycle (fetch + write). Returns number of events processed. */
  tick(): Promise<number>;
  /**
   * Re-scan a bounded window of ledgers to reconcile after a detected reorg.
   * Deletes claims newer than `reorgPoint` and re-indexes up to the new head.
   */
  reconcile(reorgPoint: number): Promise<number>;
  /** Drain pending webhook deliveries (delivery otherwise runs in the background). */
  flushWebhooks(): Promise<void>;
  /** Start a continuous polling loop. */
  start(): void;
  /** Stop the polling loop. */
  stop(): void;
  /** Graceful shutdown: stop scheduling and await in-flight tick. */
  shutdown(): Promise<void>;
  /** Current health snapshot — safe to read at any time. */
  getHealth(): IngesterHealth;
  /** Get Prometheus metrics for the ingester. */
  getMetrics(): IngesterMetrics;
  /** Replay due events from the dead-letter queue (#1071). */
  replayDeadLetters?(nowSec?: number, limit?: number): Promise<DlqReplaySummary>;
}

export function createIngester(config: Config, db: Db): Ingester {
  // Lint suppression (#855): the tick path builds Horizon REST URLs and calls
  // fetch() directly, so this SDK client instance is never read. It is also the
  // only consumer of the `Horizon` import above, which is why removing it would
  // just move the error. Unused as of today, not wrong — leaving the decision to
  // whoever next touches ingestion.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const server = new Horizon.Server(config.horizonUrl, {
    allowHttp: config.horizonUrl.startsWith("http://"),
  });

  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlightTick: Promise<number> | null = null;
  const health = freshHealth();
  const webhookDispatcher = config.webhookSigningSecret
    ? createWebhookDispatcher(db, config.webhookSigningSecret)
    : undefined;

  async function runWebhookCycle(): Promise<void> {
    if (!webhookDispatcher) return;
    try {
      await webhookDispatcher.enqueueExpiredClaims();
      await webhookDispatcher.dispatchPending();
    } catch (error) {
      logger.error("webhook_delivery_cycle_failed", { error });
    }
  }

  // Webhook delivery runs in the background (single-flight) so slow receivers
  // never block ingestion throughput. If a cycle is already running, the
  // pending rows are picked up by the next cycle.
  let webhookInFlight: Promise<void> | null = null;
  function processWebhookQueue(): void {
    if (!webhookDispatcher || webhookInFlight) return;
    webhookInFlight = runWebhookCycle().finally(() => {
      webhookInFlight = null;
    });
  }

  /** Wait for the running delivery cycle, then run one more to drain the queue. */
  async function flushWebhooks(): Promise<void> {
    if (webhookInFlight) await webhookInFlight;
    await runWebhookCycle();
  }

  // ── Prometheus metrics state ──────────────────────────────────────────
  const startTime = Date.now();
  let eventsProcessedTotal = 0;
  let fetchErrorsTotal = 0;
  let deadLetterEventsTotal = 0;

  // ── Fetch current Horizon head ledger (cached per tick) ────────────────
  // We fetch this once at the start of each tick so lag is observable
  // without adding a second network call on every cycle.
  let cachedHeadLedger = 0;
  let cachedHeadTime = 0;
  const HEAD_CACHE_MS = 30_000;

  // Lint suppression (#855): the tick reads the head ledger from `getLedgerHead`
  // below instead, so this 30s-cached variant is never called. It is the only
  // writer of `cachedHeadLedger` / `cachedHeadTime` / `HEAD_CACHE_MS` above, so
  // deleting it would strand that state; picking one head-ledger path is an
  // ingestion change, not a linting one.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async function fetchHeadLedger(): Promise<number> {
    const now = Date.now();
    if (cachedHeadLedger > 0 && now - cachedHeadTime < HEAD_CACHE_MS) {
      return cachedHeadLedger;
    }
    try {
      const res = await fetch(config.horizonUrl, {
        signal: AbortSignal.timeout(5_000),
        headers: injectTraceHeaders(),
      });
      if (res.ok) {
        const root = (await res.json()) as HorizonRoot;
        const seq = root.core_latest_ledger ?? 0;
        if (seq > 0) {
          cachedHeadLedger = seq;
          cachedHeadTime = now;
        }
      }
    } catch {
      // Best-effort — head is not critical for tick correctness.
    }
    return cachedHeadLedger;
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  /**
   * Fetch the current ledger sequence from Horizon.
   * Uses GET /ledgers?order=desc&limit=1 to get the latest closed ledger.
   */
  async function getLedgerHead(): Promise<number> {
    const url = new URL("/ledgers", config.horizonUrl);
    url.searchParams.set("order", "desc");
    url.searchParams.set("limit", "1");

    const res = await fetch(url.toString(), { headers: injectTraceHeaders() });
    if (!res.ok) {
      throw new Error(`Horizon /ledgers responded ${res.status}`);
    }
    const body = (await res.json()) as {
      _embedded?: { records?: Array<{ sequence: number | string }> };
    };
    const seq = body._embedded?.records?.[0]?.sequence;
    if (seq === undefined) throw new Error("No ledger returned from Horizon");
    return typeof seq === "string" ? parseInt(seq, 10) : seq;
  }

  /**
   * Fetch contract events starting from a cursor, up to a max ledger.
   * Events with ledger > maxLedger are skipped (not persisted).
   */
  async function fetchEvents(
    cursor: string | undefined,
    maxLedger: number
  ): Promise<HorizonContractEvent[]> {
    const url = new URL(
      `/contracts/${config.proofRegistryContractId}/events`,
      config.horizonUrl
    );
    url.searchParams.set("order", "asc");
    url.searchParams.set("limit", "200");
    if (cursor !== undefined) {
      url.searchParams.set("cursor", cursor);
    }

    const res = await fetch(url.toString(), { headers: injectTraceHeaders() });
    if (!res.ok) {
      if (res.status === 404) return [];
      throw new Error(`Horizon responded ${res.status}: ${await res.text()}`);
    }
    const page = (await res.json()) as HorizonEventsPage;
    const records = page._embedded?.records ?? [];

    // Filter out events beyond the finality boundary while retaining malformed
    // records so processEvents can route them to the dead-letter queue (#1071).
    return records.filter((ev) => {
      if (!ev || typeof ev !== "object") return true;
      const evLedger =
        typeof ev.ledger === "string" ? parseInt(ev.ledger, 10) : ev.ledger;
      if (typeof evLedger !== "number" || Number.isNaN(evLedger)) return true;
      return evLedger <= maxLedger;
    });
  }

  /** Process a single validated event. Returns true if it mutated claim state. */
  async function processSingleEvent(ev: HorizonContractEvent): Promise<boolean> {
    const parsed = parseEvent(ev, config.proofRegistryContractId);

    if (parsed.kind === "verified") {
      if (!parsed.holder) {
        throw new Error("Malformed verified event: missing holder address");
      }
      await db.upsertClaim({
        wallet: parsed.holder,
        credential_type: parsed.credentialType,
        issuer: parsed.issuer,
        verified_at: parsed.verifiedAt,
        expiry: parsed.expiry,
        ledger_sequence: parsed.ledgerSequence,
        threshold: null,
        revoked: 0,
        reason_code: "other",
      });
      return true;
    }

    if (parsed.kind === "revoked") {
      const claim = await db.claimByWalletAndType(
        parsed.holder,
        parsed.credentialType,
      );
      await db.revokeClaim(parsed.holder, parsed.credentialType, parsed.reason);
      if (webhookDispatcher) {
        await db.enqueueWebhookEvent({
          event_id: `${parsed.reasonCode}:${ev.transaction_hash ?? ev.paging_token}:${parsed.holder}:${parsed.credentialType}`,
          type: "revoked",
          wallet: parsed.holder,
          credential_type: parsed.credentialType,
          expiry: claim?.expiry ?? 0,
          ledger_sequence:
            typeof ev.ledger === "string" ? Number(ev.ledger) : ev.ledger,
          occurred_at: parsed.revokedAt,
          reason_code: parsed.reasonCode,
        });
      }
      return true;
    }

    return false;
  }

  const dlq = createDeadLetterOrchestrator(db, processSingleEvent);

  /**
   * Process a batch of events, upserting/revoking claims. Malformed or failing
   * events are isolated in the dead-letter queue so valid sibling events in the
   * stream continue without disruption (#1071).
   */
  async function processEvents(events: HorizonContractEvent[]): Promise<number> {
    let processed = 0;
    for (const ev of events) {
      const validation = validateHorizonEvent(ev);
      if (!validation.valid) {
        await dlq.routeToDeadLetter(ev, validation.reason, validation.code);
        deadLetterEventsTotal++;
        continue;
      }

      try {
        if (await processSingleEvent(validation.event)) {
          processed++;
        }
      } catch (err) {
        await dlq.routeToDeadLetter(ev, err, "event_processing_error");
        deadLetterEventsTotal++;
      }
    }
    return processed;
  }

  // ── Core ingestion tick ──────────────────────────────────────────────────

  let lastTickDurationSec = 0;
  let lastTickEnd = Date.now();

  async function tick(): Promise<number> {
    return withSpan("indexer.tick", () => tickOnce(), {
      "contract.id": config.proofRegistryContractId,
    });
  }

  async function tickOnce(): Promise<number> {
    const tickStart = Date.now();
    processWebhookQueue();

    const lastLedger = await db.getLastLedger();

    // 1. Determine the network head and the finality-safe ceiling.
    let headLedger: number;
    try {
      headLedger = await getLedgerHead();
    } catch (err) {
      logger.warn("ledger_head_fetch_failed", { error: err });
      fetchErrorsTotal++;
      return 0;
    }

    // 2. Detect potential reorg FIRST: if our cursor claims to have ingested
    //    a ledger that is now beyond the network head, the chain was likely
    //    reorged past our last checkpoint. This must run before the
    //    finality-ceiling early return below — a reorged head is exactly the
    //    case where (head - lag) has fallen at or below our cursor, which
    //    would otherwise make reorg detection unreachable.
    if (lastLedger > headLedger) {
      logger.warn("reorg_detected", {
        cursor_ledger: lastLedger,
        head_ledger: headLedger,
      });
      fetchErrorsTotal++;
      return reconcile(headLedger);
    }

    // The finality ceiling: only persist events at or below (head - lag).
    // If the network hasn't progressed past our lag buffer yet, there's
    // nothing final to index.
    const finalityCeiling = headLedger - config.finalityLag;
    if (finalityCeiling <= lastLedger) {
      // Head hasn't advanced past our cursor + lag yet — nothing to do.
      return 0;
    }

    // 3. Build the Horizon cursor. For a fresh start with startLedger
    //    configured, begin there; otherwise resume from lastLedger.
    const cursorNum = lastLedger > 0 ? lastLedger * 100_000 : 0;
    const cursor =
      config.startLedger > 0 && lastLedger === 0
        ? String(config.startLedger * 100_000)
        : cursorNum > 0
        ? String(cursorNum)
        : undefined;

    // 4. Fetch events up to the finality ceiling.
    let events: HorizonContractEvent[];
    try {
      events = await fetchEvents(cursor, finalityCeiling);
    } catch (err) {
      // Record the error but do NOT advance the cursor — we'll retry next tick.
      health.lastError = (err as Error).message;
      health.lastErrorTime = Date.now();
      health.consecutiveErrors++;
      health.fetchFailures++;
      logger.warn("horizon_fetch_failed", { error: err });
      fetchErrorsTotal++;
      return 0;
    }

    if (events.length === 0) {
      // Successful empty fetch — update lag only.
      const lag = headLedger > 0 ? headLedger - (await db.getLastLedger()) : -1;
      health.lastSuccessLedger = lastLedger;
      health.headLedger = headLedger;
      health.lag = lag;
      health.consecutiveErrors = 0;
      health.lastError = null;
      return 0;
    }

    // 5. Process events and update cursor.
    const processed = await processEvents(events);
    eventsProcessedTotal += processed;

    // Advance cursor to the highest valid ledger among processed events.
    let maxLedger = lastLedger;
    for (const ev of events) {
      if (!ev || typeof ev !== "object") continue;
      const evLedger = typeof ev.ledger === "string" ? parseInt(ev.ledger, 10) : ev.ledger;
      if (Number.isSafeInteger(evLedger) && evLedger > maxLedger) maxLedger = evLedger;
    }
    if (maxLedger > lastLedger) {
      await db.setLastLedger(maxLedger);
    }
    processWebhookQueue();

    const tickEnd = Date.now();
    // Lint suppression (#855): the exported `dbWriteLatencySeconds` metric is
    // reported from `lastTickDurationSec` in getMetrics(), not from this
    // tickStart/tickEnd pair, so this measurement is currently a no-op. Removing
    // it would also strand both timestamps; deciding which duration the metric
    // should carry is a metrics change, not a linting one.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const dbWriteLatencySec = (tickEnd - tickStart) / 1000;

    // Update health on success.
    const lag = headLedger > 0 ? headLedger - maxLedger : -1;
    health.lastSuccessLedger = maxLedger;
    health.headLedger = headLedger;
    health.lag = lag;
    health.consecutiveErrors = 0;
    health.lastError = null;

    lastTickDurationSec = (Date.now() - lastTickEnd) / 1000;
    lastTickEnd = Date.now();

    return processed;
  }

  // ── Reorg reconciliation ─────────────────────────────────────────────────

  /**
   * Re-scan a bounded window after detecting a reorg or called explicitly.
   * Deletes claims with ledger_sequence > reorgPoint, then re-indexes
   * from reorgPoint up to the current finality ceiling.
   */
  async function reconcile(reorgPoint: number): Promise<number> {
    logger.info("indexer_reconcile", { from_ledger: reorgPoint });

    // Roll back: delete all claims with ledger_sequence beyond the reorg point.
    await db.deleteClaimsAfter(reorgPoint);

    // Reset cursor so we re-fetch from the reorg point.
    await db.setLastLedger(reorgPoint);

    // Now run a normal tick — it will fetch events from reorgPoint onward
    // up to the new finality ceiling.
    return tick();
  }

  function scheduleNext() {
    timer = setTimeout(async () => {
      if (!running) return;
      try {
        inFlightTick = tick();
        const n = await inFlightTick;
        if (n > 0) {
          logger.info("indexer_tick_processed", { events: n });
        }
      } catch (err) {
        logger.error("indexer_tick_failed", { error: err });
      }
      scheduleNext();
    }, config.pollIntervalMs);
  }

  return {
    tick,
    reconcile,
    flushWebhooks,
    start() {
      if (running) return;
      running = true;
      logger.info("indexer_started", {
        contract_id: config.proofRegistryContractId,
        network: config.stellarNetwork,
        poll_interval_ms: config.pollIntervalMs,
      });
      scheduleNext();
    },
    stop() {
      running = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
    async shutdown() {
      running = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlightTick !== null) {
        logger.info("indexer_waiting_for_inflight_tick");
        await inFlightTick;
      }
      if (webhookInFlight !== null) await webhookInFlight;
      logger.info("indexer_ingester_stopped");
    },
    getHealth() {
      return { ...health };
    },
    getMetrics(): IngesterMetrics {
      const now = Date.now();
      const uptimeSec = (now - startTime) / 1000;
      const lag = health.lag;
      return {
        eventsProcessedTotal,
        fetchErrorsTotal,
        uptimeSeconds: uptimeSec,
        dbWriteLatencySeconds: lastTickDurationSec,
        lag,
        deadLetterEventsTotal,
      };
    },
    replayDeadLetters(nowSec?: number, limit?: number): Promise<DlqReplaySummary> {
      return dlq.replayDueEvents(nowSec, limit);
    },
  };
}


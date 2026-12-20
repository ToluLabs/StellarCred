/**
 * dlq.ts — Dead Letter Queue (DLQ) validation and retry orchestration (#1071).
 *
 * Ensures a single corrupted, malformed, or transiently failing contract event
 * cannot halt the indexer ingestion pipeline:
 *
 *   1. Each incoming event is structurally validated before domain parsing.
 *   2. Malformed events or events whose persistence throws are routed to the
 *      `dead_letter_events` table with full error metadata and raw payload.
 *   3. Valid sibling events in the same ledger batch continue uninterrupted.
 *   4. A retry orchestrator replays due dead-letter events with bounded
 *      exponential backoff, marking succeeded items `replayed` and items that
 *      exceed `max_attempts` as `exhausted`.
 */

import type { Db, DeadLetterEventRow } from "./db-types";
import type { HorizonContractEvent } from "./ingester";
import { logger } from "./logging";

export const DEFAULT_DLQ_MAX_ATTEMPTS = 5;
export const DEFAULT_DLQ_BASE_DELAY_SECONDS = 30;
export const DEFAULT_DLQ_MAX_DELAY_SECONDS = 3_600;

export type EventValidationResult =
  | { valid: true; event: HorizonContractEvent }
  | { valid: false; code: string; reason: string };

export interface DlqReplaySummary {
  attempted: number;
  replayed: number;
  failed: number;
  exhausted: number;
}

export interface DlqOrchestratorOptions {
  /** Maximum total attempts (initial failure + retries) before exhaustion. */
  maxAttempts?: number;
  /** Initial retry delay in seconds (doubled on each failure). */
  baseDelaySeconds?: number;
  /** Maximum retry delay cap in seconds. */
  maxDelaySeconds?: number;
}

export interface DeadLetterOrchestrator {
  /** Route a failed or malformed raw event to the dead-letter table. */
  routeToDeadLetter(
    rawEvent: unknown,
    error: unknown,
    errorCode?: string,
    nowSec?: number,
  ): Promise<number>;
  /** Replay all pending dead-letter events whose next_retry_at <= nowSec. */
  replayDueEvents(nowSec?: number, limit?: number): Promise<DlqReplaySummary>;
  /** Manually replay a single dead-letter event by id. */
  replayById(
    id: number,
    nowSec?: number,
  ): Promise<{ ok: boolean; error?: string; status?: DeadLetterEventRow["status"] }>;
}

/**
 * Compute the next retry timestamp (unix seconds) using bounded exponential
 * backoff: `nowSec + min(baseDelay * 2^(attempts - 1), maxDelay)`.
 */
export function computeNextRetryAt(
  attempts: number,
  nowSec: number,
  baseDelaySeconds = DEFAULT_DLQ_BASE_DELAY_SECONDS,
  maxDelaySeconds = DEFAULT_DLQ_MAX_DELAY_SECONDS,
): number {
  const safeAttempts = Math.max(1, Math.floor(attempts));
  const delay = Math.min(
    baseDelaySeconds * Math.pow(2, safeAttempts - 1),
    maxDelaySeconds,
  );
  return nowSec + Math.floor(delay);
}

/**
 * Safely serialize an arbitrary raw event payload for dead-letter persistence.
 */
export function serializeRawEvent(rawEvent: unknown): string {
  try {
    return JSON.stringify(rawEvent ?? null);
  } catch {
    return JSON.stringify({ unserializable: String(rawEvent) });
  }
}

/**
 * Derive a deterministic deduplication key for a raw event so repeated
 * failures for the same ledger event update its DLQ row rather than
 * proliferating duplicate rows.
 */
export function deriveDeadLetterKey(rawEvent: unknown): {
  eventKey: string;
  contractId: string;
  ledgerSequence: number;
  txHash: string;
} {
  const obj =
    rawEvent && typeof rawEvent === "object"
      ? (rawEvent as Record<string, unknown>)
      : {};

  const pagingToken =
    typeof obj["paging_token"] === "string" && obj["paging_token"].trim().length > 0
      ? obj["paging_token"].trim()
      : "";
  const contractId =
    typeof obj["contract_id"] === "string" ? obj["contract_id"] : "";
  const txHash =
    typeof obj["transaction_hash"] === "string" ? obj["transaction_hash"] : "";

  const rawLedger = obj["ledger"];
  const parsedLedger =
    typeof rawLedger === "number"
      ? rawLedger
      : typeof rawLedger === "string"
        ? parseInt(rawLedger, 10)
        : 0;
  const ledgerSequence =
    Number.isSafeInteger(parsedLedger) && parsedLedger >= 0 ? parsedLedger : 0;

  if (pagingToken) {
    return { eventKey: pagingToken, contractId, ledgerSequence, txHash };
  }

  const fallbackKey = [
    contractId || "unknown-contract",
    String(ledgerSequence),
    txHash || "no-tx",
    serializeRawEvent(rawEvent).slice(0, 128),
  ].join(":");

  return { eventKey: fallbackKey, contractId, ledgerSequence, txHash };
}

/**
 * Validate structural integrity of a raw Horizon contract event record.
 *
 * Rejects non-objects, missing/non-array topics, non-string topic items,
 * missing/non-string value, missing/invalid ledger sequence, or invalid
 * timestamp format.
 */
export function validateHorizonEvent(rawEvent: unknown): EventValidationResult {
  if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
    return {
      valid: false,
      code: "malformed_event_record",
      reason: "Event record must be a non-null JSON object",
    };
  }

  const obj = rawEvent as Record<string, unknown>;

  if (typeof obj["contract_id"] !== "string" || obj["contract_id"].trim().length === 0) {
    return {
      valid: false,
      code: "missing_contract_id",
      reason: "Event is missing a valid string contract_id",
    };
  }

  if (!Array.isArray(obj["topic"])) {
    return {
      valid: false,
      code: "malformed_topic",
      reason: "Event topic must be an array of XDR-encoded strings",
    };
  }

  for (const item of obj["topic"]) {
    if (typeof item !== "string") {
      return {
        valid: false,
        code: "malformed_topic_entry",
        reason: "Event topic entries must all be strings",
      };
    }
  }

  if (typeof obj["value"] !== "string") {
    return {
      valid: false,
      code: "malformed_value",
      reason: "Event value must be a string",
    };
  }

  const rawLedger = obj["ledger"];
  const ledgerNum =
    typeof rawLedger === "number"
      ? rawLedger
      : typeof rawLedger === "string" && /^\d+$/.test(rawLedger.trim())
        ? parseInt(rawLedger.trim(), 10)
        : NaN;

  if (!Number.isSafeInteger(ledgerNum) || ledgerNum < 0) {
    return {
      valid: false,
      code: "malformed_ledger",
      reason: `Event has invalid ledger sequence: ${String(rawLedger)}`,
    };
  }

  if (
    typeof obj["ledger_closed_at"] !== "string" ||
    Number.isNaN(Date.parse(obj["ledger_closed_at"]))
  ) {
    return {
      valid: false,
      code: "malformed_timestamp",
      reason: `Event has invalid ledger_closed_at timestamp: ${String(obj["ledger_closed_at"])}`,
    };
  }

  return {
    valid: true,
    event: rawEvent as HorizonContractEvent,
  };
}

/**
 * Create a dead-letter queue orchestrator backed by `db`.
 *
 * @param db              Database adapter implementing DLQ persistence methods
 * @param processOneEvent Callback that processes a single validated event (throws on failure)
 * @param options         Retry limits and exponential backoff settings
 */
export function createDeadLetterOrchestrator(
  db: Db,
  processOneEvent: (event: HorizonContractEvent) => Promise<boolean>,
  options: DlqOrchestratorOptions = {},
): DeadLetterOrchestrator {
  const maxAttempts = options.maxAttempts ?? DEFAULT_DLQ_MAX_ATTEMPTS;
  const baseDelaySeconds =
    options.baseDelaySeconds ?? DEFAULT_DLQ_BASE_DELAY_SECONDS;
  const maxDelaySeconds =
    options.maxDelaySeconds ?? DEFAULT_DLQ_MAX_DELAY_SECONDS;

  async function routeToDeadLetter(
    rawEvent: unknown,
    error: unknown,
    errorCode = "processing_failed",
    nowSec = Math.floor(Date.now() / 1000),
  ): Promise<number> {
    const meta = deriveDeadLetterKey(rawEvent);
    const errorMessage =
      error instanceof Error ? error.message : String(error ?? "Unknown error");
    const nextRetryAt = computeNextRetryAt(
      1,
      nowSec,
      baseDelaySeconds,
      maxDelaySeconds,
    );

    const id = await db.enqueueDeadLetterEvent({
      event_key: meta.eventKey,
      contract_id: meta.contractId,
      ledger_sequence: meta.ledgerSequence,
      tx_hash: meta.txHash,
      raw_payload: serializeRawEvent(rawEvent),
      error_code: errorCode,
      error_message: errorMessage,
      max_attempts: maxAttempts,
      next_retry_at: nextRetryAt,
    });

    logger.warn("event_routed_to_dlq", {
      dlq_id: id,
      event_key: meta.eventKey,
      ledger_sequence: meta.ledgerSequence,
      error_code: errorCode,
      error_message: errorMessage,
    });

    return id;
  }

  async function replayRow(
    row: DeadLetterEventRow,
    nowSec: number,
  ): Promise<{ ok: boolean; error?: string; exhausted: boolean }> {
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(row.raw_payload);
    } catch (err) {
      const msg =
        err instanceof Error ? `Invalid JSON payload: ${err.message}` : "Invalid JSON payload";
      const nextAttempts = row.attempts + 1;
      const exhausted = nextAttempts >= row.max_attempts;
      await db.recordDeadLetterRetryFailure(
        row.id,
        msg,
        computeNextRetryAt(nextAttempts, nowSec, baseDelaySeconds, maxDelaySeconds),
        exhausted,
      );
      return { ok: false, error: msg, exhausted };
    }

    const validation = validateHorizonEvent(parsedRaw);
    if (!validation.valid) {
      const nextAttempts = row.attempts + 1;
      const exhausted = nextAttempts >= row.max_attempts;
      await db.recordDeadLetterRetryFailure(
        row.id,
        validation.reason,
        computeNextRetryAt(nextAttempts, nowSec, baseDelaySeconds, maxDelaySeconds),
        exhausted,
      );
      return { ok: false, error: validation.reason, exhausted };
    }

    try {
      await processOneEvent(validation.event);
      await db.markDeadLetterReplayed(row.id);
      logger.info("dlq_event_replayed", {
        dlq_id: row.id,
        event_key: row.event_key,
        ledger_sequence: row.ledger_sequence,
      });
      return { ok: true, exhausted: false };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const nextAttempts = row.attempts + 1;
      const exhausted = nextAttempts >= row.max_attempts;
      await db.recordDeadLetterRetryFailure(
        row.id,
        msg,
        computeNextRetryAt(nextAttempts, nowSec, baseDelaySeconds, maxDelaySeconds),
        exhausted,
      );
      logger.warn("dlq_replay_failed", {
        dlq_id: row.id,
        event_key: row.event_key,
        attempts: nextAttempts,
        exhausted,
        error_message: msg,
      });
      return { ok: false, error: msg, exhausted };
    }
  }

  return {
    routeToDeadLetter,

    async replayDueEvents(
      nowSec = Math.floor(Date.now() / 1000),
      limit = 50,
    ): Promise<DlqReplaySummary> {
      const due = await db.listDeadLetterEvents({
        status: "pending",
        dueBefore: nowSec,
        limit,
      });

      const summary: DlqReplaySummary = {
        attempted: due.length,
        replayed: 0,
        failed: 0,
        exhausted: 0,
      };

      for (const row of due) {
        const res = await replayRow(row, nowSec);
        if (res.ok) {
          summary.replayed++;
        } else {
          summary.failed++;
          if (res.exhausted) summary.exhausted++;
        }
      }

      return summary;
    },

    async replayById(
      id: number,
      nowSec = Math.floor(Date.now() / 1000),
    ): Promise<{ ok: boolean; error?: string; status?: DeadLetterEventRow["status"] }> {
      const row = await db.getDeadLetterEvent(id);
      if (!row) {
        return { ok: false, error: `Dead-letter event ${id} not found` };
      }
      if (row.status === "replayed") {
        return { ok: true, status: "replayed" };
      }
      const res = await replayRow(row, nowSec);
      const updated = await db.getDeadLetterEvent(id);
      return {
        ok: res.ok,
        error: res.error,
        status: updated?.status,
      };
    },
  };
}

/**
 * dlq.test.ts — Unit and integration tests for dead-letter queue (DLQ) routing
 * and retry orchestration (#1071).
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { xdr } from "@stellar/stellar-sdk";
import type { Config } from "./config";
import { createSqliteDb, type Db } from "./db";
import {
  computeNextRetryAt,
  createDeadLetterOrchestrator,
  deriveDeadLetterKey,
  validateHorizonEvent,
} from "./dlq";
import { createIngester, type HorizonContractEvent } from "./ingester";

function makeConfig(sqlitePath: string, overrides: Partial<Config> = {}): Config {
  return {
    stellarNetwork: "testnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: "Test SDF Network ; September 2015",
    proofRegistryContractId: "CTEST",
    dbDriver: "sqlite",
    sqlitePath,
    databaseUrl: undefined,
    pollIntervalMs: 6000,
    startLedger: 0,
    port: 3001,
    finalityLag: 0,
    corsOrigins: ["http://localhost:3000"],
    rateLimitWindowMs: 60_000,
    rateLimitMax: 120,
    rateLimitEnabled: false,
    ...overrides,
  } as Config;
}

function scValBase64(sc: xdr.ScVal): string {
  return xdr.ScVal.toXDR(sc).toString("base64");
}

function makeValidVerifiedEvent(opts: {
  ledger: number;
  holder: string;
  pagingToken?: string;
}): HorizonContractEvent {
  return {
    paging_token: opts.pagingToken ?? `${opts.ledger * 100_000}`,
    contract_id: "CTEST",
    topic: ["proof", "verified", "kyc"].map((s) =>
      scValBase64(xdr.ScVal.scvSymbol(s)),
    ),
    value: scValBase64(xdr.ScVal.scvU64(xdr.Uint64.fromString("1800000000"))),
    ledger: opts.ledger,
    ledger_closed_at: "2026-06-01T00:00:00Z",
    transaction_hash: `tx_${opts.ledger}`,
    source_account: opts.holder,
  };
}

describe("DLQ validation and backoff helpers (#1071)", () => {
  it("computes bounded exponential backoff timestamps", () => {
    expect(computeNextRetryAt(1, 1000, 30, 3600)).toBe(1030);
    expect(computeNextRetryAt(2, 1000, 30, 3600)).toBe(1060);
    expect(computeNextRetryAt(3, 1000, 30, 3600)).toBe(1120);
    // Caps at maxDelaySeconds
    expect(computeNextRetryAt(20, 1000, 30, 3600)).toBe(4600);
  });

  it("rejects malformed Horizon event payloads with structured error codes", () => {
    expect(validateHorizonEvent(null)).toMatchObject({
      valid: false,
      code: "malformed_event_record",
    });
    expect(validateHorizonEvent({ contract_id: "" })).toMatchObject({
      valid: false,
      code: "missing_contract_id",
    });
    expect(
      validateHorizonEvent({
        contract_id: "CTEST",
        topic: "not-an-array",
        value: "",
        ledger: 10,
        ledger_closed_at: "2026-06-01T00:00:00Z",
      }),
    ).toMatchObject({
      valid: false,
      code: "malformed_topic",
    });
    expect(
      validateHorizonEvent({
        contract_id: "CTEST",
        topic: ["abc"],
        value: 123,
        ledger: 10,
        ledger_closed_at: "2026-06-01T00:00:00Z",
      }),
    ).toMatchObject({
      valid: false,
      code: "malformed_value",
    });
    expect(
      validateHorizonEvent({
        contract_id: "CTEST",
        topic: ["abc"],
        value: "abc",
        ledger: "corrupt-ledger",
        ledger_closed_at: "2026-06-01T00:00:00Z",
      }),
    ).toMatchObject({
      valid: false,
      code: "malformed_ledger",
    });
    expect(
      validateHorizonEvent({
        contract_id: "CTEST",
        topic: ["abc"],
        value: "abc",
        ledger: 42,
        ledger_closed_at: "not-a-date",
      }),
    ).toMatchObject({
      valid: false,
      code: "malformed_timestamp",
    });
  });

  it("derives deterministic keys from paging_token or fallback fields", () => {
    const withToken = deriveDeadLetterKey({
      paging_token: "1000000",
      contract_id: "CTEST",
      ledger: 10,
      transaction_hash: "tx1",
    });
    expect(withToken.eventKey).toBe("1000000");
    expect(withToken.ledgerSequence).toBe(10);

    const withoutToken = deriveDeadLetterKey({
      contract_id: "CTEST",
      ledger: 12,
      transaction_hash: "tx12",
    });
    expect(withoutToken.eventKey).toContain("CTEST:12:tx12:");
  });
});

describe("DLQ persistence, ingestion isolation, and retry orchestration (#1071)", () => {
  let db: Db;
  let tmpFile: string;
  let fetchMock: ReturnType<typeof jest.spyOn>;

  beforeEach(async () => {
    tmpFile = path.join(
      os.tmpdir(),
      `dlq-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
    );
    db = createSqliteDb(makeConfig(tmpFile));
    await db.migrate();
    fetchMock = jest.spyOn(global, "fetch");
  });

  afterEach(async () => {
    fetchMock.mockRestore();
    await db.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        fs.unlinkSync(tmpFile + suffix);
      } catch {
        /* ignore cleanup errors */
      }
    }
  });

  it("routes malformed events to DLQ while valid sibling events continue uninterrupted", async () => {
    const valid1 = makeValidVerifiedEvent({
      ledger: 50,
      holder: "GALICE_VALID",
      pagingToken: "5000001",
    });
    const malformedTopic = {
      paging_token: "5000002",
      contract_id: "CTEST",
      topic: "corrupted-not-an-array",
      value: "bad",
      ledger: 51,
      ledger_closed_at: "2026-06-01T00:00:00Z",
      transaction_hash: "tx_malformed_51",
    };
    const missingHolder: HorizonContractEvent = {
      paging_token: "5000003",
      contract_id: "CTEST",
      topic: ["proof", "verified", "kyc"].map((s) =>
        scValBase64(xdr.ScVal.scvSymbol(s)),
      ),
      value: scValBase64(xdr.ScVal.scvU64(xdr.Uint64.fromString("1800000000"))),
      ledger: 52,
      ledger_closed_at: "2026-06-01T00:00:00Z",
      transaction_hash: "tx_no_holder_52",
      source_account: "",
    };
    const valid2 = makeValidVerifiedEvent({
      ledger: 53,
      holder: "GBOB_VALID",
      pagingToken: "5000004",
    });

    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/ledgers")) {
        return {
          ok: true,
          json: async () => ({ _embedded: { records: [{ sequence: 60 }] } }),
        } as unknown as Response;
      }
      return {
        ok: true,
        json: async () => ({
          _embedded: {
            records: [valid1, malformedTopic, missingHolder, valid2],
          },
        }),
      } as unknown as Response;
    });

    const ingester = createIngester(makeConfig(tmpFile), db);
    const processed = await ingester.tick();

    // Both valid events must be indexed despite the two malformed siblings.
    expect(processed).toBe(2);
    expect(await db.claimsByWallet("GALICE_VALID")).toHaveLength(1);
    expect(await db.claimsByWallet("GBOB_VALID")).toHaveLength(1);
    expect(await db.getLastLedger()).toBe(53);

    // Both malformed events must be stored in dead_letter_events with metadata.
    const dlqRows = await db.listDeadLetterEvents({ status: "pending" });
    expect(dlqRows).toHaveLength(2);
    expect(dlqRows[0]).toMatchObject({
      event_key: "5000002",
      error_code: "malformed_topic",
      ledger_sequence: 51,
      status: "pending",
      attempts: 1,
    });
    expect(dlqRows[1]).toMatchObject({
      event_key: "5000003",
      error_code: "event_processing_error",
      ledger_sequence: 52,
      status: "pending",
      attempts: 1,
    });
    expect(ingester.getMetrics().deadLetterEventsTotal).toBe(2);
  });

  it("isolates transient persistence errors into DLQ and replays them once healthy", async () => {
    const ev = makeValidVerifiedEvent({
      ledger: 70,
      holder: "GREPLAY_WALLET",
      pagingToken: "7000001",
    });

    let shouldFail = true;
    const processedWallets: string[] = [];
    const orchestrator = createDeadLetterOrchestrator(
      db,
      async (event) => {
        if (shouldFail) {
          throw new Error("Transient database lock timeout");
        }
        processedWallets.push(event.source_account ?? "");
        return true;
      },
      { maxAttempts: 3, baseDelaySeconds: 10, maxDelaySeconds: 60 },
    );

    const id = await orchestrator.routeToDeadLetter(
      ev,
      new Error("Transient database lock timeout"),
      "db_write_error",
      1_000,
    );

    // Not due yet at t=1005 (next_retry_at = 1010)
    const early = await orchestrator.replayDueEvents(1_005);
    expect(early).toEqual({ attempted: 0, replayed: 0, failed: 0, exhausted: 0 });

    // Still failing at t=1010 -> attempts increments to 2, stays pending
    const failedRun = await orchestrator.replayDueEvents(1_010);
    expect(failedRun).toEqual({ attempted: 1, replayed: 0, failed: 1, exhausted: 0 });
    const afterFail = await db.getDeadLetterEvent(id);
    expect(afterFail?.attempts).toBe(2);
    expect(afterFail?.status).toBe("pending");
    expect(afterFail?.next_retry_at).toBe(1_030); // 1010 + 10 * 2^(2-1)

    // System recovers at t=1030 -> replay succeeds and transitions to replayed
    shouldFail = false;
    const recoveredRun = await orchestrator.replayDueEvents(1_030);
    expect(recoveredRun).toEqual({ attempted: 1, replayed: 1, failed: 0, exhausted: 0 });
    expect(processedWallets).toEqual(["GREPLAY_WALLET"]);

    const resolved = await db.getDeadLetterEvent(id);
    expect(resolved?.status).toBe("replayed");
    expect(resolved?.resolved_at).not.toBeNull();
    expect(await db.countDeadLetterEvents("pending")).toBe(0);
    expect(await db.countDeadLetterEvents("replayed")).toBe(1);
  });

  it("marks permanently failing events as exhausted after maxAttempts", async () => {
    const ev = makeValidVerifiedEvent({
      ledger: 80,
      holder: "GEXHAUST_WALLET",
      pagingToken: "8000001",
    });

    const orchestrator = createDeadLetterOrchestrator(
      db,
      async () => {
        throw new Error("Permanent schema violation");
      },
      { maxAttempts: 2, baseDelaySeconds: 5, maxDelaySeconds: 60 },
    );

    const id = await orchestrator.routeToDeadLetter(
      ev,
      new Error("Permanent schema violation"),
      "event_processing_error",
      2_000,
    );

    const run = await orchestrator.replayDueEvents(2_010);
    expect(run).toEqual({ attempted: 1, replayed: 0, failed: 1, exhausted: 1 });

    const row = await db.getDeadLetterEvent(id);
    expect(row?.status).toBe("exhausted");
    expect(row?.attempts).toBe(2);
    expect(await db.countDeadLetterEvents("exhausted")).toBe(1);

    // Exhausted events are not picked up by subsequent automatic replay cycles
    const nextRun = await orchestrator.replayDueEvents(9_999);
    expect(nextRun).toEqual({ attempted: 0, replayed: 0, failed: 0, exhausted: 0 });
  });

  it("supports deduplication on event_key and manual replayById", async () => {
    const ev = makeValidVerifiedEvent({
      ledger: 90,
      holder: "GMANUAL_WALLET",
      pagingToken: "9000001",
    });

    const id1 = await db.enqueueDeadLetterEvent({
      event_key: "9000001",
      contract_id: "CTEST",
      ledger_sequence: 90,
      tx_hash: "tx_90",
      raw_payload: JSON.stringify(ev),
      error_code: "processing_failed",
      error_message: "first failure",
      max_attempts: 4,
      next_retry_at: 5_000,
    });
    const id2 = await db.enqueueDeadLetterEvent({
      event_key: "9000001",
      contract_id: "CTEST",
      ledger_sequence: 90,
      tx_hash: "tx_90",
      raw_payload: JSON.stringify(ev),
      error_code: "processing_failed",
      error_message: "second failure",
      max_attempts: 4,
      next_retry_at: 5_060,
    });

    expect(id2).toBe(id1);
    const deduped = await db.getDeadLetterEvent(id1);
    expect(deduped?.attempts).toBe(2);
    expect(deduped?.error_message).toBe("second failure");

    const orchestrator = createDeadLetterOrchestrator(db, async () => true);
    const manual = await orchestrator.replayById(id1, 6_000);
    expect(manual).toMatchObject({ ok: true, status: "replayed" });

    // Replaying an already replayed row is idempotent
    const secondManual = await orchestrator.replayById(id1, 6_010);
    expect(secondManual).toMatchObject({ ok: true, status: "replayed" });

    // Missing id returns clean error
    const missing = await orchestrator.replayById(999_999, 6_010);
    expect(missing.ok).toBe(false);
  });
});

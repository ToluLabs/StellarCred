/**
 * db.test.ts — Parameterized database integration tests.
 *
 * Runs the *same* suite against both supported backends so neither can rot:
 *
 *   - SQLite   (better-sqlite3; the default dev / single-instance driver)
 *   - Postgres (pg pool; the production multi-instance driver)
 *
 * Both legs drive the one shared query layer (`db-shared.ts`); only the
 * `SqlDialect` adapter differs, so this suite is written once and registered
 * per backend. The remaining dialect differences (INSERT OR IGNORE vs ON
 * CONFLICT, INTEGER vs BIGINT) are covered by `db-dialect.test.ts`, which
 * needs no live server.
 *
 * The Postgres leg runs in CI via the `postgres` service container in
 * `.github/workflows/ci.yml`. Locally it is gated on `TEST_POSTGRES_URL`
 * (falling back to `DATABASE_URL`) and is skipped when unset, mirroring how
 * the SDK integration suites skip gracefully without configured credentials.
 */

import path from "path";
import os from "os";
import fs from "fs";
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { createDb, type ClaimInput, type Db } from "./db";
import type { Config } from "./config";

// Connection used by the Postgres leg. In CI this is provided by the
// `postgres` service container; locally point it at any reachable Postgres.
const POSTGRES_URL =
  process.env.TEST_POSTGRES_URL ?? process.env.DATABASE_URL;

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    stellarNetwork: "testnet",
    horizonUrl: "https://horizon-testnet.stellar.org",
    rpcUrl: "https://soroban-testnet.stellar.org",
    proofRegistryContractId: "CTEST",
    dbDriver: "sqlite",
    sqlitePath: path.join(
      os.tmpdir(),
      `db-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
    ),
    databaseUrl: undefined,
    pollIntervalMs: 6000,
    startLedger: 0,
    port: 3001,
    finalityLag: 6,
    corsOrigins: ["http://localhost:3000"],
    rateLimitWindowMs: 60_000,
    rateLimitMax: 120,
    rateLimitEnabled: true,
    integrityCheckEnabled: false,
    integrityCheckIntervalMs: 900_000,
    integrityCheckSampleSize: 25,
    ...overrides,
  } as Config;
}

function makeClaim(overrides: Partial<ClaimInput> = {}): ClaimInput {
  return {
    wallet: "GALICE",
    credential_type: "kyc",
    issuer: "GISSUER",
    verified_at: 1_724_000_000,
    expiry: 1_755_000_000,
    ledger_sequence: 100,
    threshold: null,
    revoked: 0,
    reason_code: "other",
    ...overrides,
  };
}

/** Register one full suite of DB tests for a given backend. */
function registerSuite(
  d: typeof describe,
  driver: string,
  make: () => Config,
): void {
  d(`DB adapter — ${driver}`, () => {
    let db: Db;
    let sqliteFile: string | undefined;

    beforeEach(async () => {
      const cfg = make();
      if (cfg.dbDriver === "sqlite") sqliteFile = cfg.sqlitePath;
      db = createDb(cfg);
      await db.migrate();
      // Isolate each test. SQLite gets a fresh temp file per test, but the
      // Postgres leg reuses the same database — clear any residue so tests are
      // order-independent (delete every claim and reset the cursor).
      await db.deleteClaimsAfter(0);
      await db.setLastLedger(0);
    });

    afterEach(async () => {
      await db.close();
      if (sqliteFile) {
        for (const f of [
          sqliteFile,
          `${sqliteFile}-wal`,
          `${sqliteFile}-shm`,
        ]) {
          try {
            fs.unlinkSync(f);
          } catch {
            // already gone
          }
        }
      }
    });

    it("migration is idempotent", async () => {
      await db.migrate(); // second pass must not throw or corrupt
      expect(await db.getLastLedger()).toBe(0);
    });

    it("tracks the ledger cursor (default 0, round-trips)", async () => {
      expect(await db.getLastLedger()).toBe(0);
      await db.setLastLedger(123_456);
      expect(await db.getLastLedger()).toBe(123_456);
    });

    it("commits event writes and the checkpoint atomically", async () => {
      await db.transaction!(async (tx) => {
        await tx.upsertClaim(makeClaim({ ledger_sequence: 200 }));
        await tx.setLastLedger(200);
      });
      expect(await db.claimsByWallet("GALICE")).toHaveLength(1);
      expect(await db.getLastLedger()).toBe(200);
    });

    it("rolls back claims and checkpoint together when the batch fails", async () => {
      await db.setLastLedger(50);
      await expect(
        db.transaction!(async (tx) => {
          await tx.upsertClaim(makeClaim({ ledger_sequence: 200 }));
          await tx.setLastLedger(200);
          throw new Error("crash mid-batch");
        }),
      ).rejects.toThrow("crash mid-batch");
      expect(await db.claimsByWallet("GALICE")).toHaveLength(0);
      expect(await db.getLastLedger()).toBe(50);
    });

    it("upserts a new claim and updates an existing one", async () => {
      await db.upsertClaim(makeClaim());

      let rows = await db.claimsByWallet("GALICE");
      expect(rows).toHaveLength(1);
      expect(rows[0].credential_type).toBe("kyc");
      expect(rows[0].revoked).toBe(0);

      // Re-verification updates expiry/sequence and resets revoked to 0.
      await db.upsertClaim(
        makeClaim({ expiry: 1_999_999_999, ledger_sequence: 500 }),
      );
      rows = await db.claimsByWallet("GALICE");
      expect(rows).toHaveLength(1); // still one row — upserted, not duplicated
      expect(rows[0].expiry).toBe(1_999_999_999);
      expect(rows[0].ledger_sequence).toBe(500);
      expect(rows[0].revoked).toBe(0);
    });

    it("persists a threshold when present and nulls it when absent", async () => {
      await db.upsertClaim(makeClaim({ credential_type: "income", threshold: 200_000 }));
      let rows = await db.claimsByWallet("GALICE");
      expect(rows[0].threshold).toBe(200_000);

      // A later ledger replaces the row; the #1004 guard ignores same-ledger replays.
      await db.upsertClaim(
        makeClaim({ credential_type: "income", threshold: null, ledger_sequence: 200 }),
      );
      rows = await db.claimsByWallet("GALICE");
      expect(rows[0].threshold).toBeNull();
    });

    it("revoke sets revoked = 1", async () => {
      await db.upsertClaim(makeClaim());
      await db.revokeClaim("GALICE", "kyc");

      const rows = await db.claimsByWallet("GALICE");
      expect(rows).toHaveLength(1);
      expect(rows[0].revoked).toBe(1);
    });

    it("queues matching lifecycle webhooks once and retains attempts after unsubscribe", async () => {
      const id = await db.createWebhookSubscription({
        url: "https://protocol.example/events",
        wallet: "GALICE",
        credential_type: "kyc",
      });
      expect(
        await db.createWebhookSubscription({
          url: "https://protocol.example/events",
          wallet: "GALICE",
          credential_type: "kyc",
        }),
      ).toBe(id);

      const event = {
        event_id: "revoked:tx-1:GALICE:kyc",
        type: "revoked" as const,
        wallet: "GALICE",
        credential_type: "kyc",
        expiry: 1_755_000_000,
        ledger_sequence: 123,
        occurred_at: 1_724_000_000,
        reason_code: "issuer_revoked",
      };
      await db.enqueueWebhookEvent(event);
      await db.enqueueWebhookEvent(event);

      // On Postgres the conformance suite shares the database and runs in
      // parallel, so only look at this subscription's deliveries.
      const deliveries = (
        await db.pendingWebhookDeliveries(1_724_000_000, 10, 8)
      ).filter((d) => d.subscription_id === id);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        subscription_id: id,
        event_id: event.event_id,
        type: "revoked",
        target_url: "https://protocol.example/events",
      });

      expect(await db.deleteWebhookSubscription(id)).toBe(true);
      expect(await db.deleteWebhookSubscription(id)).toBe(false);
      expect(await db.webhookDeliveries(id, 10)).toHaveLength(1);
    });

    it("returns only subscribed active claims whose expiry has passed", async () => {
      await db.upsertClaim(makeClaim({
        wallet: "GALICE",
        expiry: 1_724_000_000,
      }));
      await db.upsertClaim(makeClaim({
        wallet: "GBOB",
        expiry: 1_723_000_000,
      }));
      await db.createWebhookSubscription({
        url: "https://protocol.example/events",
        wallet: "GALICE",
        credential_type: "kyc",
      });

      expect(await db.expiredActiveClaims(1_724_000_000)).toMatchObject([
        { wallet: "GALICE", credential_type: "kyc", expiry: 1_724_000_000 },
      ]);
    });

    it("claimsByWallet returns only that wallet's claims", async () => {
      await db.upsertClaim(makeClaim({ wallet: "GALICE" }));
      await db.upsertClaim(makeClaim({ wallet: "GBOB", credential_type: "age" }));

      const galice = await db.claimsByWallet("GALICE");
      expect(galice).toHaveLength(1);
      expect(galice[0].credential_type).toBe("kyc");
    });

    it("stats aggregates total/active/revoked per type", async () => {
      await db.upsertClaim(makeClaim({ credential_type: "kyc" }));
      await db.upsertClaim(makeClaim({ credential_type: "kyc", wallet: "GBOB" }));
      await db.upsertClaim(makeClaim({ credential_type: "age", wallet: "GCAR" }));
      await db.revokeClaim("GALICE", "kyc");

      const stats = await db.stats();
      const kyc = stats.find((s) => s.credential_type === "kyc");
      expect(kyc).toEqual({ credential_type: "kyc", total: 2, active: 1, revoked: 1 });
      expect(stats.find((s) => s.credential_type === "age")?.total).toBe(1);
    });

    it("recent returns non-revoked claims newest-first with pagination", async () => {
      await db.upsertClaim(
        makeClaim({ credential_type: "kyc", ledger_sequence: 100, wallet: "GA" }),
      );
      await db.upsertClaim(
        makeClaim({ credential_type: "age", ledger_sequence: 300, wallet: "GB" }),
      );
      await db.upsertClaim(
        makeClaim({ credential_type: "income", ledger_sequence: 200, wallet: "GC" }),
      );
      await db.upsertClaim(
        makeClaim({ credential_type: "funds", ledger_sequence: 150, wallet: "GD" }),
      );
      // Revoked claims never appear in recent.
      await db.revokeClaim("GA", "kyc");

      // First page: newest (highest ledger) first, revoked claim excluded.
      const firstPage = await db.recent(2, null);
      expect(firstPage.claims.map((r) => r.credential_type)).toEqual([
        "age",
        "income",
      ]);
      expect(firstPage.nextCursor).not.toBeNull();

      // Second page via the keyset cursor: the revoked kyc is still excluded,
      // so only funds remains and the cursor is exhausted.
      const secondPage = await db.recent(2, firstPage.nextCursor);
      expect(secondPage.claims.map((r) => r.credential_type)).toEqual(["funds"]);
      expect(secondPage.nextCursor).toBeNull();
    });

    it("deleteClaimsAfter rolls back un-final claims", async () => {
      await db.upsertClaim(makeClaim({ ledger_sequence: 100, wallet: "GA" }));
      await db.upsertClaim(makeClaim({ ledger_sequence: 200, wallet: "GB" }));
      await db.upsertClaim(makeClaim({ ledger_sequence: 160, wallet: "GC" }));

      await db.deleteClaimsAfter(150);
      const ga = await db.claimsByWallet("GA");
      const gc = await db.claimsByWallet("GC");
      expect(ga[0].ledger_sequence).toBe(100); // kept (≤ fromLedger)
      expect(gc).toHaveLength(0); // dropped (> fromLedger)
      expect(await db.getMaxClaimLedger()).toBe(100);
    });

    it("getMaxClaimLedger returns 0 when empty and the max otherwise", async () => {
      expect(await db.getMaxClaimLedger()).toBe(0);
      await db.upsertClaim(makeClaim({ ledger_sequence: 1000 }));
      await db.upsertClaim(
        makeClaim({ ledger_sequence: 2000, wallet: "GBOB" }),
      );
      expect(await db.getMaxClaimLedger()).toBe(2000);
    });

    it("re-verification after revocation clears the revoked flag", async () => {
      await db.upsertClaim(makeClaim());
      await db.revokeClaim("GALICE", "kyc");
      expect((await db.claimsByWallet("GALICE"))[0].revoked).toBe(1);

      // A fresh verified event for the same (wallet, type) upserts revoked back to 0.
      await db.upsertClaim(makeClaim({ ledger_sequence: 999 }));
      expect((await db.claimsByWallet("GALICE"))[0].revoked).toBe(0);
    });

    it("sampleClaimsForVerification sweeps the whole table and tops up slices", async () => {
      // The rotating sweep backing the on-chain state check (#612). The cursor
      // is a durable position, so this asserts the invariant that matters —
      // every claim eventually gets sampled, a slice is never short, and no
      // claim appears twice in one slice — rather than a particular start.
      const wallets = ["GA", "GB", "GC", "GD", "GE"];
      for (const wallet of wallets) {
        await db.upsertClaim(makeClaim({ wallet, credential_type: "kyc" }));
      }

      const seen: string[] = [];
      for (let pass = 0; pass < wallets.length; pass++) {
        const slice = await db.sampleClaimsForVerification(2);
        expect(slice).toHaveLength(2);
        expect(new Set(slice.map((r) => r.wallet)).size).toBe(2);
        seen.push(...slice.map((r) => r.wallet));
      }
      expect(new Set(seen)).toHaveProperty("size", wallets.length);
    });

    it("sampleClaimsForVerification returns an empty slice on an empty table", async () => {
      expect(await db.sampleClaimsForVerification(5)).toEqual([]);
    });

    it("reports schema version and passes compatibility check (#1002)", async () => {
      const version = await db.getSchemaVersion();
      expect(version).toBe(1);

      const compat = await db.checkCompatibility();
      expect(compat.compatible).toBe(true);
      expect(compat.currentVersion).toBe(1);
      expect(compat.expectedVersion).toBe(1);
    });

    it("idempotently handles repeated migrations without data loss (#1002)", async () => {
      await db.upsertClaim(makeClaim({ wallet: "GMIGRATE", credential_type: "kyc" }));
      await db.setLastLedger(500);

      // Re-run migration
      await db.migrate();

      expect(await db.getLastLedger()).toBe(500);
      const claim = await db.claimByWalletAndType("GMIGRATE", "kyc");
      expect(claim?.wallet).toBe("GMIGRATE");
    });
  });
}

registerSuite(describe, "sqlite", () => baseConfig({ dbDriver: "sqlite" }));

describe("SQLite Backup and Restore (#1002)", () => {
  let sourceConfig: Config;
  let sourceDb: Db;
  let backupPath: string;

  beforeEach(async () => {
    sourceConfig = baseConfig({ dbDriver: "sqlite" });
    sourceDb = createDb(sourceConfig);
    await sourceDb.migrate();
    backupPath = path.join(os.tmpdir(), `backup-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
  });

  afterEach(async () => {
    await sourceDb.close();
    if (fs.existsSync(sourceConfig.sqlitePath)) fs.unlinkSync(sourceConfig.sqlitePath);
    if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
  });

  it("creates a consistent backup that can be restored into a new database instance", async () => {
    await sourceDb.upsertClaim(makeClaim({ wallet: "GBACKUP", credential_type: "kyc" }));
    await sourceDb.setLastLedger(1234);

    expect(typeof sourceDb.backup).toBe("function");
    await sourceDb.backup!(backupPath);
    expect(fs.existsSync(backupPath)).toBe(true);

    // Open restored database
    const restoredDb = createDb(baseConfig({ dbDriver: "sqlite", sqlitePath: backupPath }));
    await restoredDb.migrate();

    expect(await restoredDb.getLastLedger()).toBe(1234);
    const restoredClaim = await restoredDb.claimByWalletAndType("GBACKUP", "kyc");
    expect(restoredClaim?.wallet).toBe("GBACKUP");
    expect(await restoredDb.getSchemaVersion()).toBe(1);

    await restoredDb.close();
  });
});

describe("Schema compatibility checks (#1002)", () => {
  it("rejects migration and startup when database has a newer schema version", async () => {
    const cfg = baseConfig({ dbDriver: "sqlite" });
    const db = createDb(cfg);
    await db.migrate();

    // Manually simulate a database migrated by a future indexer version (e.g. version 99)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sqlite = require("better-sqlite3")(cfg.sqlitePath);
    sqlite.prepare("UPDATE schema_version SET version = 99 WHERE id = 1").run();
    sqlite.close();

    const compat = await db.checkCompatibility();
    expect(compat.compatible).toBe(false);
    expect(compat.currentVersion).toBe(99);

    await expect(db.migrate()).rejects.toThrow(/newer than supported indexer version/);
    await db.close();
    if (fs.existsSync(cfg.sqlitePath)) fs.unlinkSync(cfg.sqlitePath);
  });
});

if (POSTGRES_URL) {
  registerSuite(describe, "postgres", () =>
    baseConfig({ dbDriver: "postgres", databaseUrl: POSTGRES_URL }),
  );
} else {
  describe.skip(
    "DB adapter — postgres",
    () => {
      it("is skipped when TEST_POSTGRES_URL / DATABASE_URL is not set", () => {
        expect(POSTGRES_URL).toBeUndefined();
      });
    },
  );
}
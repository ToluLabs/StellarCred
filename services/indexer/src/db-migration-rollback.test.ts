/**
 * db-migration-rollback.test.ts — Automated migration up -> down -> up rollback
 * tests for zero-downtime blue-green deployments (#1074).
 *
 * Exercises both SQLite (always) and PostgreSQL (inside an isolated temporary
 * schema when TEST_POSTGRES_URL or DATABASE_URL is configured, so parallel CI
 * suites sharing the `public` schema are never disturbed).
 */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import type { SqlDialect } from "./db-dialect";
import { createSharedDb } from "./db-shared";
import { createSqliteDialect, type SqliteDatabase } from "./db-sqlite";
import { createPostgresDialect, type PostgresConnection } from "./db-postgres";
import {
  readSchemaVersion,
  runMigrationsDown,
  runMigrationsUp,
  verifyMigrationRollbackCycle,
} from "./db-migrations";

const POSTGRES_URL = process.env.TEST_POSTGRES_URL ?? process.env.DATABASE_URL;

interface TestHarness {
  dialect: SqlDialect;
  tableExists(tableName: string): Promise<boolean>;
  cleanup(): Promise<void>;
}

async function createSqliteHarness(): Promise<TestHarness> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const BetterSqlite3 = require("better-sqlite3") as typeof import("better-sqlite3");
  const tmpFile = path.join(
    os.tmpdir(),
    `migration-rollback-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`,
  );
  const raw = new BetterSqlite3(tmpFile) as unknown as SqliteDatabase;
  const dialect = createSqliteDialect(raw);

  return {
    dialect,
    async tableExists(tableName: string): Promise<boolean> {
      const row = await dialect.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        [tableName],
      );
      return row !== undefined;
    },
    async cleanup(): Promise<void> {
      await dialect.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        try {
          fs.unlinkSync(tmpFile + suffix);
        } catch {
          /* ignore */
        }
      }
    },
  };
}

async function createPostgresHarness(connectionString: string): Promise<TestHarness> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pg = require("pg") as typeof import("pg");
  const client = new pg.Client({ connectionString });
  await client.connect();

  const schemaName = `rollback_test_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 100_000)}`;
  await client.query(`CREATE SCHEMA "${schemaName}"`);
  await client.query(`SET search_path TO "${schemaName}"`);

  const dialect = createPostgresDialect(client as unknown as PostgresConnection);

  return {
    dialect,
    async tableExists(tableName: string): Promise<boolean> {
      const res = await client.query(
        `SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = $2`,
        [schemaName, tableName],
      );
      return res.rows.length > 0;
    },
    async cleanup(): Promise<void> {
      try {
        await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      } finally {
        await client.end();
      }
    },
  };
}

function registerRollbackSuite(
  d: typeof describe,
  label: string,
  factory: () => Promise<TestHarness>,
): void {
  d(`Migration rollback tests (up -> down -> up) — ${label} (#1074)`, () => {
    let harness: TestHarness;

    beforeEach(async () => {
      harness = await factory();
    });

    afterEach(async () => {
      await harness.cleanup();
    });

    it("executes full v0 -> v1 (up) -> v0 (down) -> v1 (up) cycle cleanly", async () => {
      const { dialect } = harness;
      expect(await readSchemaVersion(dialect)).toBe(0);

      // Forward up to v1
      const vUp = await runMigrationsUp(dialect, 1);
      expect(vUp).toBe(1);
      expect(await harness.tableExists("claims")).toBe(true);
      expect(await harness.tableExists("ledger_cursor")).toBe(true);
      expect(await harness.tableExists("dead_letter_events")).toBe(true);
      expect(await harness.tableExists("schema_version")).toBe(true);

      // Immediate rollback down to v0
      const vDown = await runMigrationsDown(dialect, 0);
      expect(vDown).toBe(0);
      expect(await harness.tableExists("claims")).toBe(false);
      expect(await harness.tableExists("ledger_cursor")).toBe(false);
      expect(await harness.tableExists("dead_letter_events")).toBe(false);
      expect(await harness.tableExists("schema_version")).toBe(false);

      // Re-run forward up to v1 and assert schema integrity + CRUD works
      const vReUp = await runMigrationsUp(dialect, 1);
      expect(vReUp).toBe(1);
      const db = createSharedDb(dialect);
      await db.upsertClaim({
        wallet: "GROLLBACK_REUP",
        credential_type: "kyc",
        issuer: "GISSUER",
        verified_at: 1_724_000_000,
        expiry: 1_755_000_000,
        ledger_sequence: 42,
        threshold: null,
        revoked: 0,
        reason_code: "other",
      });
      await db.setLastLedger(42);
      expect(await db.claimsByWallet("GROLLBACK_REUP")).toHaveLength(1);
      expect(await db.getLastLedger()).toBe(42);
    });

    it("preserves live data across blue-green v1 -> v2 (up) -> v1 (down) -> v2 (up)", async () => {
      const { dialect } = harness;
      await runMigrationsUp(dialect, 1);

      // Seed production-like data on v1
      const db = createSharedDb(dialect);
      await db.upsertClaim({
        wallet: "GALICE_BLUEGREEN",
        credential_type: "kyc",
        issuer: "GISSUER_BG",
        verified_at: 1_724_000_100,
        expiry: 1_755_000_100,
        ledger_sequence: 500,
        threshold: null,
        revoked: 0,
        reason_code: "other",
      });
      await db.setLastLedger(500);
      const submissionId = await db.insertAppSubmission(
        "BlueGreenApp",
        "Zero-downtime deploy test app",
        ["kyc"],
        "https://app.example.test/verify",
        "ops@example.test",
      );

      // Upgrade v1 -> v2 (green release)
      expect(await runMigrationsUp(dialect, 2)).toBe(2);
      expect(await harness.tableExists("issuer_metadata")).toBe(true);

      // Older v1 reader must detect version mismatch before rollback
      const compatDuringV2 = await db.checkCompatibility();
      expect(compatDuringV2.compatible).toBe(false);
      expect(compatDuringV2.currentVersion).toBe(2);

      // Emergency rollback v2 -> v1 (blue release)
      expect(await runMigrationsDown(dialect, 1)).toBe(1);
      expect(await harness.tableExists("issuer_metadata")).toBe(false);

      // Compatibility restored and zero data lost across rollback
      const compatAfterRollback = await db.checkCompatibility();
      expect(compatAfterRollback.compatible).toBe(true);
      expect(compatAfterRollback.currentVersion).toBe(1);

      const claimsAfterDown = await db.claimsByWallet("GALICE_BLUEGREEN");
      expect(claimsAfterDown).toHaveLength(1);
      expect(claimsAfterDown[0].ledger_sequence).toBe(500);
      expect(await db.getLastLedger()).toBe(500);
      expect((await db.getAppSubmission(submissionId))?.app_name).toBe("BlueGreenApp");

      // Re-run forward migration v1 -> v2 and verify integrity + data safety
      expect(await runMigrationsUp(dialect, 2)).toBe(2);
      expect(await harness.tableExists("issuer_metadata")).toBe(true);
      expect(await db.claimsByWallet("GALICE_BLUEGREEN")).toHaveLength(1);
      expect(await db.getLastLedger()).toBe(500);
    });

    it("verifyMigrationRollbackCycle reports exact version transitions and is idempotent", async () => {
      const { dialect } = harness;
      await runMigrationsUp(dialect, 1);

      const report = await verifyMigrationRollbackCycle(dialect, 1, 2);
      expect(report).toEqual({
        fromVersion: 1,
        targetVersion: 2,
        afterUpVersion: 2,
        afterDownVersion: 1,
        afterReUpVersion: 2,
      });

      // Repeated up / down calls at the same version are safe no-ops
      expect(await runMigrationsUp(dialect, 2)).toBe(2);
      expect(await runMigrationsDown(dialect, 1)).toBe(1);
      expect(await runMigrationsDown(dialect, 1)).toBe(1);
    });
  });
}

registerRollbackSuite(describe, "sqlite", createSqliteHarness);

if (POSTGRES_URL) {
  registerRollbackSuite(describe, "postgres", () =>
    createPostgresHarness(POSTGRES_URL),
  );
} else {
  describe.skip("Migration rollback tests (up -> down -> up) — postgres (#1074)", () => {
    it("is skipped when TEST_POSTGRES_URL / DATABASE_URL is not set", () => {
      expect(POSTGRES_URL).toBeUndefined();
    });
  });
}

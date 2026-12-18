/**
 * db-migrations.ts — Reversible versioned database migrations for zero-downtime
 * blue-green deployments and automated rollback verification (#1074).
 *
 * Every migration defines both an `up` and a `down` transition executed through
 * {@link SqlDialect}, so SQLite and PostgreSQL share the exact same migration
 * sequence and rollback semantics.
 */

import type { SqlDialect, SqlParam } from "./db-dialect";
import { buildIssuerMetadataTable, buildSchema } from "./db-schema";

export interface MigrationStep {
  /** Monotonic target schema version (1-based). */
  readonly version: number;
  /** Short descriptive migration name for logs and test reporting. */
  readonly name: string;
  /** Apply the forward migration from `version - 1` to `version`. */
  up(dialect: SqlDialect): Promise<void>;
  /** Roll back the migration from `version` to `version - 1`. */
  down(dialect: SqlDialect): Promise<void>;
}

export interface MigrationCycleReport {
  fromVersion: number;
  targetVersion: number;
  afterUpVersion: number;
  afterDownVersion: number;
  afterReUpVersion: number;
}

/**
 * Ordered list of reversible schema migrations.
 *
 * - v1: Baseline indexer tables, singleton cursors, and claim/webhook/DLQ indexes.
 * - v2: Additive blue-green `issuer_metadata` table + ledger index (safe to roll
 *       back to v1 without disturbing live claims or cursor state).
 */
export const INDEXER_MIGRATIONS: readonly MigrationStep[] = [
  {
    version: 1,
    name: "baseline_indexer_schema",
    async up(dialect: SqlDialect): Promise<void> {
      const schema = buildSchema(dialect);
      await dialect.exec(schema.tables);
      await dialect.migrateClaimsId();
      await dialect.exec(schema.indexes);
      await dialect.run(
        "UPDATE schema_version SET version = ? WHERE id = 1",
        [1],
      );
    },
    async down(dialect: SqlDialect): Promise<void> {
      const statements = [
        "DROP INDEX IF EXISTS idx_claims_recent",
        "DROP INDEX IF EXISTS idx_claims_verified_at",
        "DROP INDEX IF EXISTS idx_claims_issuer",
        "DROP INDEX IF EXISTS idx_claims_type",
        "DROP INDEX IF EXISTS idx_claims_wallet",
        "DROP INDEX IF EXISTS idx_claims_id",
        "DROP INDEX IF EXISTS idx_dead_letter_events_status_retry",
        "DROP INDEX IF EXISTS idx_webhook_deliveries_due",
        "DROP INDEX IF EXISTS idx_webhook_subscriptions_wallet_type",
        "DROP INDEX IF EXISTS idx_app_submissions_status",
        "DROP TABLE IF EXISTS dead_letter_events",
        "DROP TABLE IF EXISTS webhook_deliveries",
        "DROP TABLE IF EXISTS webhook_subscriptions",
        "DROP TABLE IF EXISTS app_submissions",
        "DROP TABLE IF EXISTS data_integrity_state",
        "DROP TABLE IF EXISTS ledger_cursor",
        "DROP TABLE IF EXISTS claims",
        "DROP TABLE IF EXISTS schema_version",
      ].join(";\n");
      await dialect.exec(statements);
    },
  },
  {
    version: 2,
    name: "add_issuer_metadata_table",
    async up(dialect: SqlDialect): Promise<void> {
      const ddl = [
        buildIssuerMetadataTable(dialect),
        "CREATE INDEX IF NOT EXISTS idx_issuer_metadata_ledger ON issuer_metadata (ledger_sequence DESC)",
      ].join(";\n");
      await dialect.exec(ddl);
      await dialect.run(
        "UPDATE schema_version SET version = ? WHERE id = 1",
        [2],
      );
    },
    async down(dialect: SqlDialect): Promise<void> {
      const ddl = [
        "DROP INDEX IF EXISTS idx_issuer_metadata_ledger",
        "DROP TABLE IF EXISTS issuer_metadata",
      ].join(";\n");
      await dialect.exec(ddl);
      await dialect.run(
        "UPDATE schema_version SET version = ? WHERE id = 1",
        [1],
      );
    },
  },
];

/** Read the persisted schema version, returning 0 if `schema_version` does not exist. */
export async function readSchemaVersion(dialect: SqlDialect): Promise<number> {
  try {
    const row = await dialect.get<{ version: SqlParam }>(
      "SELECT version FROM schema_version WHERE id = 1",
    );
    return row?.version == null ? 0 : Number(row.version);
  } catch {
    return 0;
  }
}

/**
 * Apply forward migrations in ascending order until `targetVersion` is reached.
 * Idempotent when the database is already at or above `targetVersion`.
 */
export async function runMigrationsUp(
  dialect: SqlDialect,
  targetVersion: number = INDEXER_MIGRATIONS[INDEXER_MIGRATIONS.length - 1].version,
  migrations: readonly MigrationStep[] = INDEXER_MIGRATIONS,
): Promise<number> {
  const current = await readSchemaVersion(dialect);
  const ordered = [...migrations].sort((a, b) => a.version - b.version);

  for (const step of ordered) {
    if (step.version > current && step.version <= targetVersion) {
      await step.up(dialect);
    }
  }

  return readSchemaVersion(dialect);
}

/**
 * Roll back applied migrations in descending order down to `targetVersion` (>= 0).
 * Idempotent when the database is already at or below `targetVersion`.
 */
export async function runMigrationsDown(
  dialect: SqlDialect,
  targetVersion: number,
  migrations: readonly MigrationStep[] = INDEXER_MIGRATIONS,
): Promise<number> {
  if (targetVersion < 0) {
    throw new Error(`Invalid rollback targetVersion: ${targetVersion}`);
  }

  const current = await readSchemaVersion(dialect);
  const reverseOrdered = [...migrations].sort((a, b) => b.version - a.version);

  for (const step of reverseOrdered) {
    if (step.version <= current && step.version > targetVersion) {
      await step.down(dialect);
    }
  }

  return readSchemaVersion(dialect);
}

/**
 * Execute a full zero-downtime migration verification cycle:
 *   up(toVersion) -> down(fromVersion) -> up(toVersion).
 */
export async function verifyMigrationRollbackCycle(
  dialect: SqlDialect,
  fromVersion: number,
  toVersion: number,
  migrations: readonly MigrationStep[] = INDEXER_MIGRATIONS,
): Promise<MigrationCycleReport> {
  if (toVersion <= fromVersion) {
    throw new Error(
      `toVersion (${toVersion}) must be strictly greater than fromVersion (${fromVersion})`,
    );
  }

  const afterUpVersion = await runMigrationsUp(dialect, toVersion, migrations);
  const afterDownVersion = await runMigrationsDown(dialect, fromVersion, migrations);
  const afterReUpVersion = await runMigrationsUp(dialect, toVersion, migrations);

  return {
    fromVersion,
    targetVersion: toVersion,
    afterUpVersion,
    afterDownVersion,
    afterReUpVersion,
  };
}

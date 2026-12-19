/**
 * db-tls.ts — Mutual TLS (mTLS) configuration for PostgreSQL connections (#1097).
 *
 * Enforces server and client certificate verification between the indexer and
 * PostgreSQL so internal credential events cannot be eavesdropped or MITM'd on
 * private cloud / cluster networks.
 */

import fs from "fs";
import type { ConnectionOptions } from "tls";

export type DbSslMode = "disable" | "require" | "verify-ca" | "verify-full";
export type DbTlsMinVersion = "TLSv1.2" | "TLSv1.3";

const VALID_SSL_MODES = new Set<DbSslMode>([
  "disable",
  "require",
  "verify-ca",
  "verify-full",
]);

const VALID_MIN_VERSIONS = new Set<DbTlsMinVersion>(["TLSv1.2", "TLSv1.3"]);

export interface DbTlsConfig {
  /**
   * TLS verification mode, aligned with libpq's `sslmode`:
   * - `disable`: plaintext connection (local dev only)
   * - `require`: encrypt traffic without CA verification
   * - `verify-ca`: verify server certificate chains to `caPath`
   * - `verify-full`: verify CA chain AND server hostname/SAN (recommended for mTLS)
   */
  mode: DbSslMode;
  /** Path to PEM-encoded CA certificate bundle used to verify the Postgres server. */
  caPath?: string;
  /** Path to PEM-encoded client certificate presented by the indexer for mTLS. */
  certPath?: string;
  /** Path to PEM-encoded private key matching `certPath`. */
  keyPath?: string;
  /** Optional TLS SNI / expected server hostname override. */
  serverName?: string;
  /** Minimum TLS protocol version (default: "TLSv1.3" when mTLS is active, else "TLSv1.2"). */
  minVersion?: DbTlsMinVersion;
}

export interface FileReader {
  readFileSync(filePath: string, encoding: BufferEncoding): string;
}

function trimOrUndefined(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves and validates PostgreSQL TLS / mTLS settings from environment
 * variables. Supports both StellarCred's `DB_SSL_*` variables and standard
 * libpq `PGSSL*` aliases (`PGSSLMODE`, `PGSSLROOTCERT`, `PGSSLCERT`, `PGSSLKEY`).
 */
export function resolveDbTlsConfig(
  env: NodeJS.ProcessEnv = process.env,
): DbTlsConfig {
  const rawMode = trimOrUndefined(env["DB_SSL_MODE"] ?? env["PGSSLMODE"]);
  const caPath = trimOrUndefined(env["DB_SSL_CA_PATH"] ?? env["PGSSLROOTCERT"]);
  const certPath = trimOrUndefined(env["DB_SSL_CERT_PATH"] ?? env["PGSSLCERT"]);
  const keyPath = trimOrUndefined(env["DB_SSL_KEY_PATH"] ?? env["PGSSLKEY"]);
  const serverName = trimOrUndefined(env["DB_SSL_SERVER_NAME"]);
  const rawMinVersion = trimOrUndefined(env["DB_SSL_MIN_VERSION"]);

  const hasAnyCert = Boolean(caPath || certPath || keyPath);

  let mode: DbSslMode;
  if (rawMode === undefined) {
    // If operator supplied certificate files without explicitly setting
    // DB_SSL_MODE, fail safe by defaulting to strict verify-full.
    mode = hasAnyCert ? "verify-full" : "disable";
  } else {
    const normalized = rawMode.toLowerCase() as DbSslMode;
    if (!VALID_SSL_MODES.has(normalized)) {
      throw new Error(
        `DB_SSL_MODE must be one of disable | require | verify-ca | verify-full, got: "${rawMode}"`,
      );
    }
    mode = normalized;
  }

  let minVersion: DbTlsMinVersion | undefined;
  if (rawMinVersion !== undefined) {
    if (!VALID_MIN_VERSIONS.has(rawMinVersion as DbTlsMinVersion)) {
      throw new Error(
        `DB_SSL_MIN_VERSION must be "TLSv1.2" or "TLSv1.3", got: "${rawMinVersion}"`,
      );
    }
    minVersion = rawMinVersion as DbTlsMinVersion;
  }

  // Fail closed on contradictory or incomplete TLS configurations.
  if (mode === "disable" && hasAnyCert) {
    throw new Error(
      "DB_SSL_MODE is set to \"disable\" while TLS certificate paths are configured. " +
        "Set DB_SSL_MODE=verify-full (or verify-ca) to enable mTLS, or unset the certificate paths.",
    );
  }

  if ((certPath && !keyPath) || (!certPath && keyPath)) {
    throw new Error(
      "Mutual TLS requires both DB_SSL_CERT_PATH and DB_SSL_KEY_PATH to be set together.",
    );
  }

  if ((mode === "verify-ca" || mode === "verify-full") && !caPath) {
    throw new Error(
      `DB_SSL_MODE="${mode}" requires DB_SSL_CA_PATH (or PGSSLROOTCERT) to verify the PostgreSQL server certificate.`,
    );
  }

  const effectiveMinVersion: DbTlsMinVersion | undefined =
    mode === "disable"
      ? undefined
      : (minVersion ?? (caPath && certPath && keyPath ? "TLSv1.3" : "TLSv1.2"));

  return {
    mode,
    caPath,
    certPath,
    keyPath,
    serverName,
    minVersion: effectiveMinVersion,
  };
}

/**
 * Returns true when full mutual TLS is configured (server CA verification plus
 * client certificate and private key).
 */
export function isMtlsEnabled(tls: DbTlsConfig | undefined): boolean {
  if (!tls) return false;
  return (
    (tls.mode === "verify-ca" || tls.mode === "verify-full") &&
    Boolean(tls.caPath && tls.certPath && tls.keyPath)
  );
}

function readPemFile(
  filePath: string,
  label: string,
  expectedMarker: RegExp,
  reader: FileReader,
): string {
  let content: string;
  try {
    content = reader.readFileSync(filePath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read PostgreSQL TLS ${label} at "${filePath}": ${message}`);
  }

  if (!expectedMarker.test(content)) {
    throw new Error(
      `Invalid PEM format for PostgreSQL TLS ${label} at "${filePath}".`,
    );
  }
  return content;
}

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;
const PEM_KEY_RE =
  /-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----/;

/**
 * Converts a validated {@link DbTlsConfig} into the `ssl` option accepted by
 * `pg.Pool`. Reads and validates PEM files eagerly at startup so broken paths
 * or malformed certificates fail immediately rather than on the first query.
 */
export function buildPgSslOptions(
  tls: DbTlsConfig | undefined,
  reader: FileReader = fs,
): false | ConnectionOptions {
  if (!tls || tls.mode === "disable") {
    return false;
  }

  if ((tls.certPath && !tls.keyPath) || (!tls.certPath && tls.keyPath)) {
    throw new Error(
      "Mutual TLS requires both certPath and keyPath to be provided together.",
    );
  }

  if ((tls.mode === "verify-ca" || tls.mode === "verify-full") && !tls.caPath) {
    throw new Error(
      `PostgreSQL TLS mode "${tls.mode}" requires caPath to verify the server certificate.`,
    );
  }

  const options: ConnectionOptions = {
    rejectUnauthorized: tls.mode === "verify-ca" || tls.mode === "verify-full",
    minVersion: tls.minVersion ?? "TLSv1.2",
  };

  if (tls.caPath) {
    options.ca = readPemFile(tls.caPath, "CA certificate", PEM_CERT_RE, reader);
  }

  if (tls.certPath && tls.keyPath) {
    options.cert = readPemFile(tls.certPath, "client certificate", PEM_CERT_RE, reader);
    options.key = readPemFile(tls.keyPath, "client private key", PEM_KEY_RE, reader);
  }

  if (tls.serverName) {
    options.servername = tls.serverName;
  }

  // Match libpq `verify-ca`: verify the server certificate against the CA bundle
  // without enforcing hostname/SAN matching. `verify-full` uses Node's default
  // strict `tls.checkServerIdentity`.
  if (tls.mode === "verify-ca") {
    options.checkServerIdentity = () => undefined;
  }

  return options;
}

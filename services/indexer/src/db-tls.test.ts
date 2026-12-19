import fs from "fs";
import path from "path";
import {
  buildPgSslOptions,
  isMtlsEnabled,
  resolveDbTlsConfig,
  type FileReader,
} from "./db-tls";

const SAMPLE_CERT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtestcertdata123456",
  "-----END CERTIFICATE-----",
].join("\n");

const SAMPLE_KEY = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtestkeydata",
  "-----END PRIVATE KEY-----",
].join("\n");

function makeMemoryReader(files: Record<string, string>): FileReader {
  return {
    readFileSync(filePath: string): string {
      if (!(filePath in files)) {
        throw new Error(`ENOENT: no such file or directory, open '${filePath}'`);
      }
      return files[filePath];
    },
  };
}

describe("db-tls (#1097)", () => {
  describe("resolveDbTlsConfig", () => {
    it("defaults to disable when no TLS env vars are set", () => {
      const cfg = resolveDbTlsConfig({});
      expect(cfg.mode).toBe("disable");
      expect(cfg.caPath).toBeUndefined();
      expect(cfg.certPath).toBeUndefined();
      expect(cfg.keyPath).toBeUndefined();
      expect(isMtlsEnabled(cfg)).toBe(false);
    });

    it("resolves full mTLS config with TLSv1.3 default when all cert paths are set", () => {
      const cfg = resolveDbTlsConfig({
        DB_SSL_MODE: "verify-full",
        DB_SSL_CA_PATH: "/certs/ca.crt",
        DB_SSL_CERT_PATH: "/certs/indexer.crt",
        DB_SSL_KEY_PATH: "/certs/indexer.key",
        DB_SSL_SERVER_NAME: "postgres.internal",
      });
      expect(cfg).toEqual({
        mode: "verify-full",
        caPath: "/certs/ca.crt",
        certPath: "/certs/indexer.crt",
        keyPath: "/certs/indexer.key",
        serverName: "postgres.internal",
        minVersion: "TLSv1.3",
      });
      expect(isMtlsEnabled(cfg)).toBe(true);
    });

    it("auto-selects verify-full when cert paths are provided without DB_SSL_MODE", () => {
      const cfg = resolveDbTlsConfig({
        DB_SSL_CA_PATH: "/certs/ca.crt",
        DB_SSL_CERT_PATH: "/certs/indexer.crt",
        DB_SSL_KEY_PATH: "/certs/indexer.key",
      });
      expect(cfg.mode).toBe("verify-full");
      expect(isMtlsEnabled(cfg)).toBe(true);
    });

    it("supports standard libpq PGSSL* environment aliases", () => {
      const cfg = resolveDbTlsConfig({
        PGSSLMODE: "verify-ca",
        PGSSLROOTCERT: "/etc/ssl/ca.crt",
        PGSSLCERT: "/etc/ssl/client.crt",
        PGSSLKEY: "/etc/ssl/client.key",
        DB_SSL_MIN_VERSION: "TLSv1.2",
      });
      expect(cfg.mode).toBe("verify-ca");
      expect(cfg.caPath).toBe("/etc/ssl/ca.crt");
      expect(cfg.certPath).toBe("/etc/ssl/client.crt");
      expect(cfg.keyPath).toBe("/etc/ssl/client.key");
      expect(cfg.minVersion).toBe("TLSv1.2");
      expect(isMtlsEnabled(cfg)).toBe(true);
    });

    it("rejects invalid DB_SSL_MODE values", () => {
      expect(() => resolveDbTlsConfig({ DB_SSL_MODE: "prefer" })).toThrow(
        /DB_SSL_MODE must be one of/,
      );
    });

    it("rejects invalid DB_SSL_MIN_VERSION values", () => {
      expect(() =>
        resolveDbTlsConfig({
          DB_SSL_MODE: "require",
          DB_SSL_MIN_VERSION: "TLSv1.0",
        }),
      ).toThrow(/DB_SSL_MIN_VERSION must be/);
    });

    it("fails closed when DB_SSL_MODE=disable is combined with cert paths", () => {
      expect(() =>
        resolveDbTlsConfig({
          DB_SSL_MODE: "disable",
          DB_SSL_CA_PATH: "/certs/ca.crt",
        }),
      ).toThrow(/DB_SSL_MODE is set to "disable"/);
    });

    it("fails closed when client cert is set without key or vice versa", () => {
      expect(() =>
        resolveDbTlsConfig({
          DB_SSL_MODE: "verify-full",
          DB_SSL_CA_PATH: "/certs/ca.crt",
          DB_SSL_CERT_PATH: "/certs/indexer.crt",
        }),
      ).toThrow(/requires both DB_SSL_CERT_PATH and DB_SSL_KEY_PATH/);

      expect(() =>
        resolveDbTlsConfig({
          DB_SSL_MODE: "verify-full",
          DB_SSL_CA_PATH: "/certs/ca.crt",
          DB_SSL_KEY_PATH: "/certs/indexer.key",
        }),
      ).toThrow(/requires both DB_SSL_CERT_PATH and DB_SSL_KEY_PATH/);
    });

    it("fails closed when verify-ca or verify-full is missing DB_SSL_CA_PATH", () => {
      expect(() => resolveDbTlsConfig({ DB_SSL_MODE: "verify-full" })).toThrow(
        /requires DB_SSL_CA_PATH/,
      );
      expect(() => resolveDbTlsConfig({ DB_SSL_MODE: "verify-ca" })).toThrow(
        /requires DB_SSL_CA_PATH/,
      );
    });
  });

  describe("buildPgSslOptions", () => {
    it("returns false when TLS is disabled or undefined", () => {
      expect(buildPgSslOptions(undefined)).toBe(false);
      expect(buildPgSslOptions({ mode: "disable" })).toBe(false);
    });

    it("builds strict verify-full mTLS options with CA, client cert, key, and SNI", () => {
      const reader = makeMemoryReader({
        "/certs/ca.crt": SAMPLE_CERT,
        "/certs/indexer.crt": SAMPLE_CERT,
        "/certs/indexer.key": SAMPLE_KEY,
      });

      const ssl = buildPgSslOptions(
        {
          mode: "verify-full",
          caPath: "/certs/ca.crt",
          certPath: "/certs/indexer.crt",
          keyPath: "/certs/indexer.key",
          serverName: "postgres",
          minVersion: "TLSv1.3",
        },
        reader,
      );

      expect(ssl).not.toBe(false);
      if (ssl !== false) {
        expect(ssl.rejectUnauthorized).toBe(true);
        expect(ssl.ca).toBe(SAMPLE_CERT);
        expect(ssl.cert).toBe(SAMPLE_CERT);
        expect(ssl.key).toBe(SAMPLE_KEY);
        expect(ssl.servername).toBe("postgres");
        expect(ssl.minVersion).toBe("TLSv1.3");
        // verify-full relies on Node's default strict hostname/SAN verifier
        expect(ssl.checkServerIdentity).toBeUndefined();
      }
    });

    it("disables hostname matching only in verify-ca mode while keeping CA verification", () => {
      const reader = makeMemoryReader({ "/certs/ca.crt": SAMPLE_CERT });
      const ssl = buildPgSslOptions(
        { mode: "verify-ca", caPath: "/certs/ca.crt" },
        reader,
      );

      expect(ssl).not.toBe(false);
      if (ssl !== false) {
        expect(ssl.rejectUnauthorized).toBe(true);
        expect(typeof ssl.checkServerIdentity).toBe("function");
        expect(
          ssl.checkServerIdentity!("mismatch.internal", {} as never),
        ).toBeUndefined();
      }
    });

    it("fails fast on missing certificate files or invalid PEM contents", () => {
      const emptyReader = makeMemoryReader({});
      expect(() =>
        buildPgSslOptions(
          { mode: "verify-full", caPath: "/missing/ca.crt" },
          emptyReader,
        ),
      ).toThrow(/Failed to read PostgreSQL TLS CA certificate/);

      const badPemReader = makeMemoryReader({
        "/certs/ca.crt": "not-a-valid-pem",
      });
      expect(() =>
        buildPgSslOptions(
          { mode: "verify-full", caPath: "/certs/ca.crt" },
          badPemReader,
        ),
      ).toThrow(/Invalid PEM format/);
    });
  });

  describe("mTLS infrastructure artifacts", () => {
    const repoRoot = path.resolve(__dirname, "../../..");

    it("provides docker-compose.mtls.yml enforcing verify-full and read-only cert mounts", () => {
      const compose = fs.readFileSync(
        path.join(repoRoot, "docker-compose.mtls.yml"),
        "utf8",
      );
      expect(compose).toContain("DB_SSL_MODE: verify-full");
      expect(compose).toContain("DB_SSL_CA_PATH:");
      expect(compose).toContain("DB_SSL_CERT_PATH:");
      expect(compose).toContain("DB_SSL_KEY_PATH:");
      expect(compose).toContain("internal: true");
    });

    it("provides hardened pg_hba.mtls.conf rejecting plaintext TCP and requiring clientcert=verify-full", () => {
      const hba = fs.readFileSync(
        path.join(repoRoot, "docker/postgres/pg_hba.mtls.conf"),
        "utf8",
      );
      expect(hba).toContain("hostnossl all");
      expect(hba).toContain("reject");
      expect(hba).toContain("hostssl all");
      expect(hba).toContain("clientcert=verify-full");
    });

    it("provides postgresql.mtls.conf enforcing TLSv1.3", () => {
      const pgConf = fs.readFileSync(
        path.join(repoRoot, "docker/postgres/postgresql.mtls.conf"),
        "utf8",
      );
      expect(pgConf).toContain("ssl = on");
      expect(pgConf).toContain("ssl_min_protocol_version = 'TLSv1.3'");
      expect(pgConf).toContain("ssl_ca_file =");
    });
  });
});

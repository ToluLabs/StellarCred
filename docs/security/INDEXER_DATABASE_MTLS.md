# Mutual TLS (mTLS) for Indexer-to-PostgreSQL Communication

This guide describes how to enforce **mutual TLS (mTLS)** between the StellarCred ProofRegistry indexer (`services/indexer`) and PostgreSQL so that all internal credential-event traffic is encrypted and mutually authenticated on private cluster networks.

## Architecture

- **Server authentication**: The indexer verifies the PostgreSQL server certificate against a pinned internal CA (`DB_SSL_CA_PATH`) and validates the server hostname/SAN (`DB_SSL_MODE=verify-full`).
- **Client authentication**: The indexer presents a client certificate (`DB_SSL_CERT_PATH` + `DB_SSL_KEY_PATH`) signed by the same CA. PostgreSQL enforces `clientcert=verify-full` in [`docker/postgres/pg_hba.mtls.conf`](../../docker/postgres/pg_hba.mtls.conf) and rejects all non-TLS TCP connections (`hostnossl ... reject`).
- **Protocol hardening**: Both sides default to **TLS 1.3** (`ssl_min_protocol_version = 'TLSv1.3'`, `DB_SSL_MIN_VERSION=TLSv1.3`).

## Environment Variables

| Variable | libpq Alias | Required for mTLS | Description |
| :--- | :--- | :--- | :--- |
| `DB_SSL_MODE` | `PGSSLMODE` | Yes (`verify-full`) | One of `disable`, `require`, `verify-ca`, `verify-full`. |
| `DB_SSL_CA_PATH` | `PGSSLROOTCERT` | Yes | Path to the PEM-encoded CA certificate bundle. |
| `DB_SSL_CERT_PATH` | `PGSSLCERT` | Yes | Path to the PEM-encoded indexer client certificate (`CN` must match `POSTGRES_USER`). |
| `DB_SSL_KEY_PATH` | `PGSSLKEY` | Yes | Path to the PEM-encoded indexer client private key (`chmod 600`). |
| `DB_SSL_MIN_VERSION` | — | Optional | `TLSv1.2` or `TLSv1.3` (defaults to `TLSv1.3` when mTLS is active). |
| `DB_SSL_SERVER_NAME` | — | Optional | Explicit SNI / hostname override for certificate verification. |

### Fail-Closed Startup Validation

`resolveDbTlsConfig()` and `buildPgSslOptions()` in [`services/indexer/src/db-tls.ts`](../../services/indexer/src/db-tls.ts) validate the configuration eagerly before opening any database pool:

1. Setting `DB_SSL_MODE=disable` while any certificate path is configured fails startup.
2. Providing `DB_SSL_CERT_PATH` without `DB_SSL_KEY_PATH` (or vice versa) fails startup.
3. Setting `verify-ca` or `verify-full` without `DB_SSL_CA_PATH` fails startup.
4. Missing files or malformed PEM headers fail startup immediately.

## Quick Start with Docker Compose

1. **Generate certificates** (for local/staging testing; in production, issue certificates from your internal PKI, Vault, or cert-manager):

   ```bash
   bash scripts/generate-mtls-certs.sh ./certs/mtls indexer postgres
   ```

   Ensure `server.key` is owned by the PostgreSQL container UID (UID `70` on `postgres:16-alpine`) with mode `0600`.

2. **Launch with the mTLS compose override**:

   ```bash
   export POSTGRES_PASSWORD="replace-with-strong-secret"
   export PROOF_REGISTRY_CONTRACT_ID="C..."
   docker compose -f docker-compose.yml -f docker-compose.mtls.yml up -d
   ```

   The override in [`docker-compose.mtls.yml`](../../docker-compose.mtls.yml):
   - Places PostgreSQL on an `internal: true` bridge network (`internal_db`) with no host port published.
   - Mounts [`docker/postgres/postgresql.mtls.conf`](../../docker/postgres/postgresql.mtls.conf) and [`docker/postgres/pg_hba.mtls.conf`](../../docker/postgres/pg_hba.mtls.conf) read-only.
   - Mounts the indexer client certificate and key read-only under `/run/secrets/mtls/`.

## Verification

1. **Confirm plaintext connections are rejected**:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.mtls.yml exec postgres \
     psql "postgresql://indexer@127.0.0.1:5432/indexer?sslmode=disable"
   # Expected: FATAL: no pg_hba.conf entry for host "127.0.0.1", user "indexer", database "indexer", no encryption
   ```

2. **Confirm active mTLS session**:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.mtls.yml exec postgres \
     psql -U indexer -d indexer -c "SELECT pid, ssl, version, cipher, client_dn FROM pg_stat_ssl JOIN pg_stat_activity USING (pid);"
   ```

## Certificate Rotation

1. Issue new `server.crt` / `indexer.crt` certificates signed by the active CA (or a bundle containing both old and new CAs during CA rotation).
2. Replace the mounted certificate files on disk.
3. Reload PostgreSQL (`pg_ctl reload` or `SELECT pg_reload_conf();`) — PostgreSQL reloads `ssl_*` files without dropping existing connections.
4. Perform a rolling restart of the indexer containers so new `pg.Pool` connections load the rotated client certificate.

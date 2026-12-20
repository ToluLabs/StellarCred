# StellarCred Indexer Service

An event ingestion and query service for StellarCred's on-chain Soroban contracts.

The indexer continuously polls Soroban contract events emitted by `ProofRegistry` (and other registry contracts), ingests them into a local database (SQLite or PostgreSQL), and exposes a lightweight HTTP API for client applications, wallets, and community explorers. Read endpoints are public by default; authenticated app review and webhook subscription management are write operations.

---

## Features

- **Soroban Contract Event Ingestion**: Monitors ledger events (`submitted`, `revoked`, `paused`, `unpaused`) according to the authoritative [docs/EVENTS.md](../../docs/EVENTS.md) schema and maintains verified claim state per wallet.
- **Pluggable Database Storage**: Supports SQLite (for local development and single-instance deployments) and PostgreSQL (for production multi-instance deployments).
- **CORS Policy**: Configurable origin allowlisting (`CORS_ORIGIN` / `CORS_ALLOWED_ORIGINS`) with secure default-deny in production.
- **Per-IP Rate Limiting**: Built-in fixed-window rate limiting responding with HTTP `429 Too Many Requests` and `Retry-After` headers.
- **Claim Lifecycle Webhooks**: Authenticated wallet/claim-type subscriptions receive signed revocation and expiry notifications with durable retry state.
- **Zero Identity Exposure**: Ingests and stores only public on-chain commitments and verification metadata. No user identity fields are stored or processed.
- **On-chain data integrity**: Periodically re-reads a rotating sample of indexed claims out of `ProofRegistry` and reports any drift as a Prometheus metric, so event-derived state can be checked against the contracts it was derived from instead of being trusted blindly.

---

## Contract Events Reference

For the authoritative specification of all contract events, topic tuples, payload structures, and drift-prevention guarantees across all StellarCred contracts, see [docs/EVENTS.md](../../docs/EVENTS.md).

For the ordering keys, inclusive/exclusive boundaries, duplicate handling, and stale/invalid cursor behavior of `/recent`, GraphQL paging, and ingestion replay, see [docs/INDEXER_CURSOR_CONTRACT.md](../../docs/INDEXER_CURSOR_CONTRACT.md).

---

## Security & Architecture

### CORS Configuration
Cross-Origin Resource Sharing (CORS) is enforced via `CORS_ORIGIN` (or `CORS_ALLOWED_ORIGINS`):
- **Development**: Defaults to `http://localhost:3000` when unset.
- **Production**: Defaults to same-origin / default-deny when unset.
- **Custom Origins**: Supply comma-separated origins (e.g. `https://stellarcred.app, https://app.stellarcred.xyz`) or `*` for public access.

### Rate Limiting
To prevent scraping and denial-of-service, all HTTP endpoints are protected by per-IP rate limiting:
- **Default limits**: 120 requests per 60-second window per IP.
- **Headers included**:
  - `RateLimit-Limit`: Maximum requests permitted within the window.
  - `RateLimit-Remaining`: Remaining request quota in the current window.
  - `RateLimit-Reset`: Number of seconds until the rate limit window resets.
- **429 Response**: When the quota is exceeded, the server returns status `429` with a `Retry-After: <seconds>` header and `{ "error": "too many requests", "retryAfter": <seconds> }`.

### Authentication & API Key Policy
- **Decision**: Public read endpoints (`/health`, `/claims`, `/stats`, `/recent`) do **not** require API keys.
- **Rationale**: The indexer provides read access to public, non-sensitive blockchain state. Requiring API keys for reads would introduce friction for decentralized dApp frontends, community explorers, and wallet integrations. Abuse resistance is achieved via per-IP rate limiting and CORS policy rather than API key gating.

---

## HTTP API Endpoints

Responses are JSON unless noted otherwise. Read endpoints are public by default;
administrative writes and webhook subscription management require `API_KEY`.

### 1. `GET /health`
Returns the operational health of the indexer and the last processed ledger sequence.
```json
{
  "status": "ok",
  "ready": true,
  "service": "stellarcred-indexer",
  "version": "1.0.0",
  "timestamp": 1724000000000,
  "uptimeSeconds": 3600,
  "lastLedger": 1234567,
  "headLedger": 1234570,
  "lag": 3,
  "consecutiveErrors": 0,
  "lastError": null,
  "lastErrorTime": null,
  "lastSuccessLedger": 1234567,
  "fetchAttempts": 1204,
  "fetchFailures": 0
}
```

`status` is `"ok"`, `"degraded"` (a fetch failed, fewer than 3 consecutive
failures) or `"error"` (3 or more consecutive failures — the indexer is
stalled). `ready` is `false` when `status` is `"error"`.

Answers `503` with the same document shape when the database cannot be read:
`status` becomes `"error"`, `ready` is `false`, and an `error` field carries
the failure message.

See `docs/HEALTHCHECKS.md` for the full contract and deployment integration
guidance.

### 2. `GET /claims?wallet=G...`
Retrieves all recorded credential claims (active and revoked) for a Stellar wallet address.
```json
{
  "wallet": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  "claims": [
    {
      "wallet": "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      "credential_type": "kyc",
      "issuer": "GISSUER...",
      "verified_at": 1724000000,
      "expiry": 1755000000,
      "ledger_sequence": 1234560,
      "threshold": null,
      "revoked": 0,
      "expired": false,
      "state": "active"
    }
  ]
}
```

`expired` and `state` are **derived**, not event-sourced — the contract emits no expiry event, so the indexer evaluates `expiry <= now` itself. See [Expiry semantics](#expiry-semantics--the-documented-guarantee) for exactly what that does and does not guarantee, and treat `state: "active"` as "not revoked and not past the indexed expiry" rather than as proof the claim still validates.

### 3. `GET /stats`
Returns aggregated claim counts grouped by credential type.
```json
{
  "stats": [
    {
      "credential_type": "kyc",
      "total": 150,
      "active": 145,
      "revoked": 5
    }
  ]
}
```

### 4. `GET /recent?limit=20&cursor=<opaque>`
Returns recent active (non-revoked) verified claims, newest first.

Pagination is **keyset (cursor) based** — ordered by `(ledger_sequence, id)` and
driven by the opaque `nextCursor` returned with each page, so the feed stays
stable (no duplicates or skipped rows) while new claims are ingested between
requests, and there is no OFFSET skip cost on large tables. Omit `cursor` for
the first page; a `null` `nextCursor` means there are no more claims. `limit`
(default `20`, clamped to a max of `100`) controls the page size.

```json
{
  "claims": [...],
  "limit": 20,
  "nextCursor": "MTA6MTI="
}
```

### Real-time claim subscriptions (`#392`)

The `/recent` feed and `/claims?wallet=` snapshot are the two endpoints the
SDK's `subscribeClaims()` helper (`@stellarcred/sdk`, see
[frontend/packages/sdk/README.md](../../frontend/packages/sdk/README.md))
composes into a push subscription: it tails `/recent` once per poll for
`gained` events (keyset cursor over `nextCursor`), and periodically re-reads
`/claims?wallet=` to reconcile `revoked` flags into `lost` events. Protocols
can therefore build their own feeds from the same pair without touching
Soroban RPC, or call the helper directly.

Because every subscription tick costs one `/recent` call plus one `/claims`
call per wallet per `resyncMs`, size `RATE_LIMIT_MAX` for the expected
`watched-wallets / resync-interval` request rate when serving many
subscribers.

---

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `DB_DRIVER` | Database driver (`sqlite` or `postgres`) | `sqlite` |
| `SQLITE_PATH` | Path to SQLite database file | `./data/indexer.db` |
| `DATABASE_URL` | PostgreSQL connection string | — |
| `DB_POOL_MAX` | Max pooled Postgres connections per process | `10` |
| `DB_POOL_MIN` | Connections kept warm even while idle | `2` |
| `DB_POOL_IDLE_TIMEOUT_MS` | Close an unused connection after this long | `10000` |
| `DB_POOL_CONNECTION_TIMEOUT_MS` | Fail a query that cannot get a connection within this long (`0` = wait forever) | `5000` |
| `DB_POOL_MAX_USES` | Recycle a connection after this many uses (`0` = never) | `7500` |
| `DB_POOL_PREPARED_STATEMENTS` | Send parameterised queries as named prepared statements | `true` |
| `RPC_URL` | Soroban RPC endpoint URL | `https://soroban-testnet.stellar.org` |
| `HORIZON_URL` | Stellar Horizon endpoint URL | `https://horizon-testnet.stellar.org` |
| `PROOF_REGISTRY_CONTRACT_ID` | Deployed `ProofRegistry` contract address | *(Required)* |
| `POLL_INTERVAL_SECONDS` | Polling interval in seconds | `6` |
| `START_LEDGER` | Ledger sequence to start indexing from | `0` |
| `PORT` | HTTP API port | `3001` |
| `CORS_ORIGIN` | Allowed CORS origins (comma-separated or `*`) | `http://localhost:3000` (dev) / Deny (prod) |
| `RATE_LIMIT_WINDOW_SECONDS` | Sliding-window duration | `60` |
| `RATE_LIMIT_MAX` | Max requests per window for anonymous client IPs | `120` |
| `RATE_LIMIT_MAX_API_KEY` | Max requests per window for authenticated API keys (defaults to `RATE_LIMIT_MAX`) | `RATE_LIMIT_MAX` |
| `RATE_LIMIT_ENABLED` | Enable or disable rate limiting (`true`/`false`) | `true` |
| `WEBHOOK_SIGNING_SECRET` | HMAC-SHA256 secret for lifecycle webhook delivery (minimum 32 characters) | — |
| `API_KEY` | Required to manage webhook subscriptions; also gates protected read endpoints | — |
| `INTEGRITY_CHECK_ENABLED` | Periodically verify sampled claims against on-chain contract state (`true`/`false`) | `true` |
| `INTEGRITY_CHECK_INTERVAL_SECONDS` | Seconds between on-chain verification passes | `900` |
| `INTEGRITY_CHECK_SAMPLE_SIZE` | Claims compared against contract state per pass | `25` |

---

## Database Backend Selection & Tradeoffs

The indexer is a thin storage layer over one of two backends, selected at
startup with the `DB_DRIVER` environment variable:

| `DB_DRIVER` | Engine          | Connection config            | Best for |
|---|---|---|---|
| `sqlite` (default) | better-sqlite3 (`journal_mode=WAL`) | `SQLITE_PATH` | local dev, demos, single-instance / hobby deployments |
| `postgres` | node-postgres pool | `DATABASE_URL` | production multi-instance deployments |

**How selection works.** `loadConfig()` reads `DB_DRIVER` (defaulting to
`sqlite`) and validates it. `createDb()` then returns the matching adapter and
runs the schema migrations for that engine. `DATABASE_URL` **must** be set
when `DB_DRIVER=postgres` (and is ignored by the SQLite adapter). Everything
above the adapter — the ingester and the HTTP API — is backend-agnostic and
talks only to the `Db` interface, so adding a new backend means implementing
that interface, not touching the business logic.

**Tradeoffs.**

- **Operational scale** — SQLite is embedded in the process (zero
  infrastructure,  single file, WAL for concurrent readers) and is perfect for
  local development and single-instance nodes. Postgres is a standalone
  service that supports concurrent writers and many readers, which is what a
  multi-instance / horizontally-scaled deployment needs.
- **Concurrency** — SQLite allows a single writer process; if you run more than
  one indexer instance against the same SQLite file you can corrupt/resolve the
  cursor incorrectly. Postgres serializes writes with row-level locking and a
  shared cursor row.
- **Operational tooling** — Postgres gives you replication, backups, managed
  hosting, and point-in-time recovery out of the box; SQLite needs your own
  file-backup strategy.
- **Dependency footprint** — SQLite (via `better-sqlite3`) adds a native
  module to `node_modules`; the Postgres driver (`pg`) is pure JS. Choose the
  default (`sqlite`) unless you actually need Postgres's scaling and tooling.

> **Recommendation:** run `sqlite` in development and single-instance
> production; enable `postgres` only when you need multiple reader/writer
> instances or managed database tooling.

**Testing both backends.** The worker test suite runs the **same DB test
matrix against SQLite and Postgres** (`src/db.test.ts`). Coverage includes
schema migrations (idempotency), ledger-cursor updates, claim upserts,
revokes, `claimsByWallet`, `stats`, paginated `recent`, `deleteClaimsAfter`
and `getMaxClaimLedger`. The SQLite leg always runs locally; the Postgres leg
runs in CI (via the `postgres` service container in `.github/workflows/ci.yml`)and locally whenever `TEST_POSTGRES_URL` (or `DATABASE_URL`) points at a live
Postgres, and is skipped otherwise:

```bash
# SQLite leg only (no Postgres reachable):
npm test

# Both legs, against a local Postgres, e.g. `docker run ... -p 5432:5432 postgres`: 
TEST_POSTGRES_URL=postgres://user:pass@localhost:5432/db npm test
```

Because the two engines use different SQL dialects (`INSERT OR IGNORE` vs
`ON CONFLICT`, `INTEGER` vs `BIGINT`), the matrix is exactly where silent
cross-backend divergences surface (e.g. Postgres returning `BIGINT` columns as
strings) — running it on both is how we keep either backend from rotting.

### Connection pooling and prepared statements

Under peak ledger ingestion the indexer runs several queries per event (read
cursor, upsert claim, read claims for webhooks, …). An unbounded pool turns that
burst into one Postgres connection per in-flight query, which exhausts
`max_connections` and makes every other client time out. The Postgres adapter is
therefore bounded and tunable:

| Setting | What it controls | Why it matters |
|---|---|---|
| `DB_POOL_MAX` | Hard ceiling on pooled connections per process | Size it as `(max_connections − reserved) / indexer replicas`. If the pool is full, queries queue rather than opening more connections. |
| `DB_POOL_MIN` | Connections kept warm | Avoids paying TCP + auth + TLS on the first queries of an idle period. `0` is fine for spiky, low-traffic deployments. |
| `DB_POOL_IDLE_TIMEOUT_MS` | Idle reaping | Returns connections to the server under low load. |
| `DB_POOL_CONNECTION_TIMEOUT_MS` | Acquire timeout | Turns exhaustion into a fast, logged error instead of an ingest loop that hangs forever. |
| `DB_POOL_MAX_USES` | Connection rotation | Spreads load across replicas / a pooler and bounds per-connection memory growth. |
| `DB_POOL_PREPARED_STATEMENTS` | Named prepared statements | Each parameterised statement is parsed and planned once per connection instead of once per execution. Set `false` when the indexer connects through PgBouncer in transaction mode, which cannot reuse session-level prepared statements. |

Prepared statements are named deterministically from the statement text (a
SHA-1 of the bound SQL), so every connection and every process agrees on the
name. DDL batches (`migrate()`) deliberately use the unnamed simple-query
protocol, which is what allows a multi-statement `CREATE TABLE …; CREATE INDEX
…;` batch. An idle client that the server drops (restart, failover) is logged
and replaced on the next acquisition rather than crashing the indexer.

Pool saturation is observable from the database side with
`SELECT state, count(*) FROM pg_stat_activity WHERE datname = current_database() GROUP BY state;`
and per-connection from `pg_stat_activity.backend_start` (high `maxUses` churn
shows up as short-lived backends).

---

## Protocol claim lifecycle webhooks

Protocols with ongoing access should **gate each request using the live
`hasClaim`/on-chain check, then reconcile their existing access state when a
revocation or expiry notification arrives**. Neither is sufficient alone:
request-time checks prevent stale grants at the next request, while webhook
notifications let a protocol proactively close sessions, positions, or
subscriptions that are already active.

The indexer queues notifications for one exact `(wallet, claimType)` pair.
Issuer revocations are detected from indexed ProofRegistry events; expiry is
detected by the regular indexer poll once `expiry <= now`. Delivery is
asynchronous and eventual, with a delay bounded by the configured polling
interval, finality lag, and delivery retries. The upgraded ProofRegistry also
emits an event for holder self-revocation; deployments on older contract
versions must upgrade before those revocations can generate notifications.
The normal request-time on-chain check remains necessary.

Set both `API_KEY` and a random `WEBHOOK_SIGNING_SECRET` of at least 32
characters before registering subscriptions. The API key protects subscription
management. The webhook secret signs deliveries and is never returned by the
API; configure the same secret in the receiver's secret manager and never
expose it in a browser/client. Subscription URLs must use HTTPS and resolve
only to public IP addresses.

### Manage subscriptions

All routes below require `Authorization: Bearer <API_KEY>` or `X-API-Key`.
Subscriptions are specific to one wallet and claim type; create one per pair
the protocol relies on.

```http
POST /webhooks/subscriptions
Content-Type: application/json

{
  "url": "https://protocol.example/stellarcred/events",
  "wallet": "G...",
  "claimType": "kyc"
}
```

The response is `{ "id": 12, "wallet": "G...", "claimType": "kyc" }`.
Repeated registration of the same URL/wallet/type is idempotent. List with
`GET /webhooks/subscriptions?wallet=G...`, inspect recent attempts with
`GET /webhooks/subscriptions/:id/deliveries`, and remove a subscription with
`DELETE /webhooks/subscriptions/:id`. Removing a subscription does not cancel
deliveries already queued for it.

### Event payload and signature

The indexer sends `claim.revoked` or `claim.expired` JSON payloads:

```json
{
  "eventId": "revoked:...",
  "type": "claim.revoked",
  "wallet": "G...",
  "claimType": "kyc",
  "expiry": 1755000000,
  "ledgerSequence": 1234560,
  "occurredAt": 1724000000,
  "reasonCode": "issuer_revoked"
}
```

For expiry, `type` is `claim.expired`, `occurredAt` is the credential expiry,
and `reasonCode` is `credential_expired`. Delivery includes
`X-StellarCred-Timestamp` (Unix seconds) and
`X-StellarCred-Signature: sha256=<hex>`. Verify it as HMAC-SHA256 over
`<timestamp>.<raw request body>` with `WEBHOOK_SIGNING_SECRET`, compare
signatures in constant time, and reject stale timestamps. Use `eventId` for
idempotency: successful delivery is at-least-once, not exactly-once.
Unsuccessful attempts retry with exponential backoff (5 seconds, doubling up
to one hour) for at most eight attempts. Inspect delivery history and reconcile
from the chain if retries are exhausted.

---

## Consistency, Finality & Reorg Guarantees

- **Cursor Progression**: The indexer stores the last successfully processed ledger sequence in database metadata. In the event of a restart, ingestion resumes seamlessly from the saved checkpoint without skipping events.
- **Idempotency**: Ingested events and claim records are keyed by `(contract_id, topic, ledger_sequence, tx_hash)`, making replays and repeated ingestion fully idempotent.
- **Finality**: Stellar consensus achieves deterministic single-slot finality (~5 seconds per ledger). By polling confirmed ledgers via Soroban RPC `getEvents`, the indexer avoids unconfirmed/mempool race conditions.
- **Verified Against Chain State**: The guarantees above are about the *indexing pipeline*, and none of them prove the derived table still agrees with the contracts. That is checked separately and continuously — see [On-chain data integrity](#on-chain-data-integrity) below.

---

## On-chain data integrity

Everything in the `claims` table is *derived*: it is rebuilt from contract events and never read back from the contract. The finality lag and reorg reconciliation above keep ingestion honest, but they cannot catch every way the derived state can drift:

- an event missed during a Horizon/Soroban RPC outage,
- a bug in event decoding that writes a plausible-looking but wrong `expiry` or `issuer`,
- a reorg the reconcile path handled imperfectly — it deletes rows *above* the reorg point, but a row written *below* it from a fork that won is not reachable by that rollback,
- a revoke that happened in a transaction whose event the indexer never saw.

So the indexer periodically re-reads a sample of its own claims out of contract state and reports every disagreement.

### How it works

1. **Sample.** `sampleClaimsForVerification` returns the next `INTEGRITY_CHECK_SAMPLE_SIZE` claims past a durable cursor in `data_integrity_state`, topping the slice back up from the start when it runs off the end. Successive passes therefore sweep the whole table rather than re-verifying the same head rows forever.
2. **Read.** Each sampled claim's `(wallet, credential_type)` is read from `ProofRegistry` over Soroban RPC `getLedgerEntries`, which returns the stored `ProofRecord` — the same durable entry `is_verified` / `get_record` read. No simulated transaction or submitted authorization is involved.
3. **Compare.** The indexed row is compared field-by-field against the record, and each disagreement is reported as a typed mismatch.
4. **Report.** Mismatch counts are published as metrics, and the full detail is available over HTTP.

The expiry decision uses the **chain's own clock** (the newest closed ledger's timestamp), not the host's, so it stays correct on a machine whose wall clock has drifted.

### Mismatch kinds

| Kind | Meaning |
|---|---|
| `missing_on_chain` | The indexer serves a live claim the contract has no record of — a missed event, or a reorg the rollback could not reach. |
| `revoked_on_chain` | The contract's record is `revoked` but the indexer never saw the revoke event. |
| `revoked_in_index` | The indexer says revoked but the contract's record is not — an over-eager reconcile or rollback. |
| `expiry_mismatch` / `verified_at_mismatch` | The indexed timestamp differs from the stored one — a decoding bug, or stale data from a fork. |
| `threshold_mismatch` / `issuer_mismatch` | The indexed value differs from the stored one. |

### Metrics and alerting

Published on `/metrics` alongside the existing indexer series:

| Metric | Type | Use |
|---|---|---|
| `indexer_state_mismatches` | gauge | **The alerting series.** Claims that disagreed with the contract in the last completed pass. |
| `indexer_state_checked` | gauge | Claims compared in the last completed pass. |
| `indexer_state_mismatches_total` | counter | Cumulative mismatches. Alert on `rate()` of this, not on `indexer_state_mismatches` directly. |
| `indexer_state_mismatches_by_kind{kind="…"}` | counter | Per-kind breakdown, for routing a decoding bug differently from a missed revocation. |
| `indexer_state_checks_total` | counter | Passes run. |
| `indexer_state_checks_incomplete_total` | counter | Passes in which at least one sampled claim could not be read. |
| `indexer_state_check_errors` | gauge | Unreadable claims in the last pass. |
| `indexer_state_last_check_timestamp_seconds` | gauge | When the last pass finished; `0` if none has. |
| `indexer_state_last_success_timestamp_seconds` | gauge | When the last pass read *every* sampled claim. |
| `indexer_state_last_check_duration_seconds` | gauge | Duration of the last pass. |

Alert on `indexer_state_mismatches > 0` sustained over a few passes, and separately on a stale `indexer_state_last_success_timestamp_seconds`.

**A read failure is never counted as a mismatch.** Only claims the contract actually answered for can produce one; unreadable claims move `indexer_state_check_errors` and mark the pass incomplete. Without this split an RPC outage would fire the data-integrity alarm for an infrastructure problem, and the signal would stop being trustworthy.

### Running it

On demand:

```http
GET /integrity/status
```
Operational metadata — when the last pass ran, whether it read everything, and the most recent mismatches with full detail. Public, like `/health`.

```http
POST /integrity/check[?sampleSize=25]
```
Runs a pass immediately and returns its report. Gated by `API_KEY` when one is configured: each call costs one RPC read per sampled claim *and* advances the rotating cursor, so an unauthenticated caller could both exhaust the RPC quota and starve the periodic sweep. Overlapping calls share the in-flight pass rather than running concurrently.

`POST /integrity/check` returns:

```json
{
  "checked": 25,
  "unreadable": 0,
  "mismatchCount": 1,
  "complete": true,
  "durationSeconds": 0.42,
  "mismatches": [
    {
      "wallet": "G…",
      "credential_type": "kyc",
      "ledger_sequence": 1234560,
      "kinds": ["revoked_on_chain"],
      "indexed": { "revoked": 0, "expiry": 1755000000, "verified_at": 1724000000, "threshold": null, "issuer": "GISSUER…" },
      "chain":  { "revoked": true, "expiry": 1755000000, "verifiedAt": 1724000000, "threshold": null, "issuer": "GISSUER…" }
    }
  ]
}
```

Note that the checker **reports** drift; it does not repair it. Remediation is a reindex (`START_LEDGER` rewind) or a manual reconcile once the cause is known.

### Expiry semantics — the documented guarantee

`ProofRegistry` enforces expiry **lazily, at read time**:

```text
is_verified => valid = !revoked && expiry > ledger.timestamp()
```

Three consequences pin down what the indexer may claim:

1. **Expiry emits no event, so the indexer does not fold it into `revoked`.** There is no `expired` topic. `revoked` therefore keeps a single, narrow meaning — *the issuer or holder revoked this claim on-chain* — and is a faithful mirror of the stored `ProofRecord.revoked` flag. Mixing in time-based expiry would conflate two different facts and make "did we see the revoke event?" unanswerable.
2. **The indexer computes expiry itself, from indexed data.** Every claim row carries the `expiry` timestamp from the `submitted` event, so the indexer evaluates `expiry <= now` and surfaces the result as derived `expired` / `state` fields on `/claims` and `/recent`. This is exact — the timestamp is indexed data, not a guess — and it matches the contract's strict comparison (`expiry == now` is already expired, because `is_verified` requires `expiry > timestamp`). `state` is `"revoked"`, then `"expired"`, then `"active"`.
3. **An expired claim still needs a live chain check to be authoritative.** The contract TTL-bumps the persistent entry up to its `expiry` (`ProofRegistry::bump_ttl`), so once expiry elapses the entry can be evicted from contract state entirely and `get_record` returns `None`. At that point the chain can no longer confirm anything about the claim, and only the fact that it *was* issued survives — on-chain, nowhere.

**What this means for you as a consumer.** Use the indexer to list and to pre-filter, and use it as a cache for claims the chain still holds state for. For a claim the indexer reports as `state: "expired"`, make the live `is_verified` / `check_claim` call before acting — as the existing request-time on-chain check guidance above already says. Do not read `state: "active"` as proof the claim still validates; it means "not revoked and not past the indexed expiry", which is the strongest statement event-derived state can support.

**And for the checker itself**: a claim missing from contract storage counts as `missing_on_chain` only when it is *not* locally expired. A missing entry for an expired claim is the expected steady state, not drift — otherwise this alert would fire forever on every claim that has simply aged out.

---

## Local Development Guide

This section walks through setting up and running the indexer on your local machine — covering environment variables, schema migrations, the start command, and running tests.

### Prerequisites

- **Node.js** 20 or later
- **npm** (bundled with Node.js)
- A deployed `ProofRegistry` contract ID (from `scripts/deploy.sh`), or use a testnet contract for local work
- **PostgreSQL** only if you set `DB_DRIVER=postgres`; SQLite (the default) has no external dependency

### 1. Install dependencies

```bash
cd services/indexer
npm install
```

### 2. Configure environment variables

Copy the example below into a `.env` file inside `services/indexer/`:

```bash
# ── Database ──────────────────────────────────────────────────────────────────
# Use sqlite (default) for local dev; set postgres for a live Postgres instance.
DB_DRIVER=sqlite
SQLITE_PATH=./data/indexer.db

# If DB_DRIVER=postgres, set this instead:
# DATABASE_URL=postgres://indexer:indexer@localhost:5432/indexer

# ── Stellar network ───────────────────────────────────────────────────────────
# Options: testnet | mainnet | futurenet
STELLAR_NETWORK=testnet

# Optional overrides — omit to use the preset URLs for STELLAR_NETWORK.
# RPC_URL=https://soroban-testnet.stellar.org
# HORIZON_URL=https://horizon-testnet.stellar.org
# NETWORK_PASSPHRASE=Test SDF Network ; September 2015

# ── Required ─────────────────────────────────────────────────────────────────
# Deployed ProofRegistry contract address (56-char Soroban contract ID starting with C).
PROOF_REGISTRY_CONTRACT_ID=

# ── Polling ───────────────────────────────────────────────────────────────────
POLL_INTERVAL_SECONDS=6
# Ledger sequence to begin indexing from. 0 = latest.
START_LEDGER=0

# ── HTTP server ───────────────────────────────────────────────────────────────
PORT=3001

# ── CORS (dev default: http://localhost:3000) ─────────────────────────────────
# CORS_ORIGIN=http://localhost:3000

# ── Optional security ─────────────────────────────────────────────────────────
# API_KEY=                        # gates webhook subscription management
# WEBHOOK_SIGNING_SECRET=         # min 32 chars; signs outbound webhook payloads
```

The only **required** variable is `PROOF_REGISTRY_CONTRACT_ID`. All others have safe defaults for local development.

### 3. Run database migrations

Migrations run **automatically on startup** — no separate migration command is needed. When the indexer starts (via `npm start` or `npm run dev`), `createDb()` executes all `CREATE TABLE IF NOT EXISTS` and index DDL statements for the configured backend. The schema is fully idempotent, so restarting the indexer against an existing database is safe.

If you want to verify the schema without starting the HTTP server and event loop, build and inspect the SQLite file directly:

```bash
npm run build
node -e "require('./dist/db.js').createDb(require('./dist/config.js').loadConfig()).then(() => { console.log('Schema applied.'); process.exit(0); })"
```

### 4. Build TypeScript

```bash
npm run build
```

This compiles `src/` to `dist/` via `tsc`. The `start` script requires a prior build.

### 5. Start the indexer

```bash
npm start
```

Or, to build and start in one step:

```bash
npm run dev
```

The HTTP API is available at `http://localhost:3001` (or `PORT` if overridden). Check `GET /health` to confirm the indexer is running and inspect the last processed ledger.

### 6. Run local polling (watching events)

With `PROOF_REGISTRY_CONTRACT_ID` set and a reachable Soroban RPC endpoint, `npm start` begins polling automatically. Adjust the cadence with `POLL_INTERVAL_SECONDS` (default `6`). To start from a specific ledger instead of the saved cursor:

```bash
START_LEDGER=12345678 npm start
```

To index against both networks locally (e.g. a local `stellar-quickstart` node), set `STELLAR_NETWORK=standalone` and override `RPC_URL` and `HORIZON_URL` to point at your local instance.

### 7. Run tests

```bash
# SQLite only (no external dependencies):
npm test

# SQLite + Postgres (requires a running Postgres instance):
TEST_POSTGRES_URL=postgres://user:pass@localhost:5432/testdb npm test
```

The test suite (`jest`, configured in `jest.config.js`) covers the HTTP API, ingester, CORS, rate limiting, database schema (both backends), webhooks, and on-chain integrity checks. See [Database Backend Selection & Tradeoffs](#database-backend-selection--tradeoffs) for details on the two-backend matrix.

### 8. Lint and type-check

```bash
# Full check: env-sync validation + lint + tests
npm run check

# Check only that .env.example stays in sync with config.ts
npm run check-env
```

### Common issues

| Symptom | Likely cause | Fix |
|---|---|---|
| `Missing required env var: PROOF_REGISTRY_CONTRACT_ID` | The variable is unset | Add it to your `.env` file |
| `DB_DRIVER must be "sqlite" or "postgres"` | Typo in `DB_DRIVER` | Use exactly `sqlite` or `postgres` |
| `Mixed-network configuration detected` | `RPC_URL` or `NETWORK_PASSPHRASE` belongs to a different network than `STELLAR_NETWORK` | Remove conflicting overrides or update `STELLAR_NETWORK` |
| `WEBHOOK_SIGNING_SECRET must contain at least 32 characters` | Secret is too short | Use a random 32+ character string |
| Postgres tests skipped | `TEST_POSTGRES_URL` is unset | Set it to a live Postgres connection string |

---

## Development & Testing

```bash
# Install dependencies
npm install

# Run unit and integration tests (SQLite by default; add TEST_POSTGRES_URL
# to also exercise the Postgres backend — see "Database Backend Selection")
npm test

# Run only the new parsing-and-persistence test suite (#820)
npm test -- --testPathPattern=tests/indexer

# Build TypeScript to dist/
npm run build

# Lint (see the note below the block)
npm run lint

# Start the indexer
npm start

# Query-latency regression gate (needs a reachable Postgres + pgbench)
npm run build
DATABASE_URL=postgres://indexer:indexer@localhost:5432/indexer npm run bench:pgbench

# Only validate the gate's comparison logic (no database needed)
npm run bench:pgbench:self-test
```

### Query latency regression benchmark

`perf/pgbench/queries.sql` runs the indexer's four hottest statements — the
per-wallet read, the keyset `/recent` page, the `/stats` aggregate, and the
claim upsert — against the schema the migrations create, seeded with a
deterministic 50k-row dataset. `scripts/pgbench-latency.mjs` builds the schema
through `dist/db.js`, seeds it, runs `pgbench`, and compares the mean
transaction latency with `perf/pgbench/baseline.json`. The CI job
`Indexer pgbench latency regression (Postgres)` runs the same gate; a run fails
only when latency exceeds `max(baseline × 2.5, 20 ms)`, so CI jitter on a fast
query does not break the build. Re-record the baseline deliberately (in the PR
that changes the query) with:

```bash
DATABASE_URL=postgres://… npm run bench:pgbench -- --write-baseline
```

See [perf/pgbench/README.md](perf/pgbench/README.md) for how the workload is built
and what the numbers mean.

### Test suites

| Suite | File | What it covers |
|-------|------|----------------|
| Ingester (finality/reorg) | `src/ingester.test.ts` | Finality lag, reorg rollback, reconcile |
| API endpoints | `src/api.test.ts` | HTTP contract for every endpoint |
| Database adapter | `src/db.test.ts` | SQLite + Postgres schema and query correctness |
| **Database conformance** | `src/db-conformance.test.ts` | Conformance suite for SQLite and PostgreSQL: schema creation, event ingestion, query paths, rollback behavior, and index/cursor checks (#1003) |
| **Parsing & persistence** | `tests/indexer.test.ts` | Event XDR parsing, upsertClaim idempotency, revocation, cursor durability |

The `tests/indexer.test.ts` suite (added for [#820](https://github.com/ToluLabs/StellarCred/issues/820))
covers the critical parsing-and-persistence paths:

- `upsertClaim` writes new claims and updates on conflict
- `revokeClaim` marks only the targeted wallet+type, leaving others untouched
- `getLastLedger` / `setLastLedger` persist and round-trip the scan cursor
- `ingester.tick()` parses real XDR-encoded Horizon events via mocked fetch and persists them

Fixtures live in `fixtures/indexer/` and are auto-generated on first run. Delete
them and re-run the tests to regenerate from the current XDR encoding logic.
`npm run lint` runs ESLint 9 over `src/` using [eslint.config.mjs](eslint.config.mjs),
which replaces the legacy `.eslintrc.json` that sat here unread: ESLint was never
added to this service's dependencies, so the config never ran. It is still not in
`package-lock.json`, because the build and test jobs install with `npm ci` and that
fails as soon as `package.json` and the lockfile disagree. Install the lint
toolchain once per clone:

```bash
npm install --no-save --no-package-lock eslint@9 @eslint/js@9 typescript-eslint@8
```

`.github/workflows/lint.yml` installs the same toolchain in CI and fails the run on
any error-level rule; the only warning-level rule is
`@typescript-eslint/no-explicit-any`, held back by seven pre-existing uses at XDR,
API and SDK-resolver boundaries. See CONTRIBUTING.md §Linting for the monorepo-wide
contract.

---

## Docker & Container Deployment

### Build & Run Container

```bash
docker build -t stellarcred-indexer services/indexer
docker run -p 3001:3001 \
  -e PROOF_REGISTRY_CONTRACT_ID=C... \
  -e RPC_URL=https://soroban-testnet.stellar.org \
  stellarcred-indexer
```

### Docker Compose
You can run the indexer alongside PostgreSQL and other services via the root `docker-compose.yml`:

```bash
docker compose up indexer
```

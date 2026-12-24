# Docker

This directory holds the container build files and Prometheus alert rules for
StellarCred. The Compose files live at the repository root:
`docker-compose.yml` and `docker-compose.redis.yml`.

## Files in `docker/`

- `Dockerfile.dev` — pinned toolchain image: Rust, Stellar CLI 27, Node 20,
  pnpm 9, nargo 1.0.0-beta.9 and bb 0.87.0. No port is exposed; mount the
  repository at `/workspace`.
- `Dockerfile.reproducible` — reproducible WASM build image for the Soroban
  contracts. No port is exposed; bind-mount a host directory at `/out` for the
  built `.wasm` files.
- `prometheus/alert.rules.yml` — Prometheus alerting rules
  (`stellarcred_alerts` group).

## Docker Compose services

### `docker-compose.yml`

| Service    | Host port                | Container port |
| ---------- | ------------------------ | -------------- |
| `indexer`  | `${INDEXER_PORT:-3001}`  | `3001`         |
| `frontend` | `${FRONTEND_PORT:-3000}` | `3000`         |

Build sources:

- `indexer`: `./services/indexer` (`services/indexer/Dockerfile`)
- `frontend`: `./frontend` (`frontend/Dockerfile`)

Healthchecks:

- `indexer`: `GET http://localhost:3001/health` must return HTTP 200.
- `frontend`: none in Compose. It waits for the `indexer` healthcheck
  (`depends_on` with `condition: service_healthy`).

Notes:

- The `indexer` image declares `EXPOSE 3000` and a `HEALTHCHECK` on port
  `3000`. The Compose service sets `PORT=3001`, publishes `3001`, and
  overrides the healthcheck to use `http://localhost:3001/health`.
- The `indexer` SQLite database is stored in the `indexer_data` volume at
  `/data/indexer.db`.

### `docker-compose.redis.yml`

| Service | Image            | Host port | Container port | Healthcheck      |
| ------- | ---------------- | --------- | -------------- | ---------------- |
| `redis` | `redis:7-alpine` | `6379`    | `6379`         | `redis-cli ping` |

Optional Redis instance for local development and integration testing. Data is
stored in the `redis-data` volume.

## Health endpoint and metrics reference

Use these endpoints when checking container health or configuring Prometheus
scrapes. See `docs/HEALTHCHECKS.md` for response fields and semantics.

| Service  | Health endpoint               | Metrics endpoint   | Port   |
| -------- | ----------------------------- | ------------------ | ------ |
| Indexer  | `GET /health`                 | `GET /metrics`     | `3001` |
| Frontend | `GET /api/health` (liveness)  | `GET /api/metrics` | `3000` |
| Frontend | `GET /api/ready` (readiness)  | —                  | `3000` |
| Redis    | `redis-cli ping` returns PONG | None               | `6379` |

The indexer returns HTTP 200 while it can serve requests, even when it reports
`status: "degraded"` or `status: "error"`. Check the JSON `ready` field to
detect a stalled ingester. The indexer also exposes `GET /integrity/status`.

## Healthcheck verification notes

Start the stack and wait for the healthchecks:

```sh
docker compose up -d --wait
```

`--wait` returns only after the `indexer` healthcheck is healthy. The
`frontend` service starts after that.

Check the health status of each container:

```sh
docker compose ps
docker inspect --format '{{json .State.Health}}' "$(docker compose ps -q indexer)"
```

Query the health endpoints directly from the host:

```sh
curl -fsS http://localhost:3001/health
curl -fsS http://localhost:3000/api/health
curl -fsS http://localhost:3000/api/ready
```

Check that the indexer is actually ready, not only responding:

```sh
curl -fsS http://localhost:3001/health | node -e \
  "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.exit(JSON.parse(s).ready?0:1))"
```

Verify the optional Redis healthcheck:

```sh
docker compose -f docker-compose.redis.yml up -d --wait
docker compose -f docker-compose.redis.yml ps
docker compose -f docker-compose.redis.yml exec redis redis-cli ping
```

A container shows `healthy` only after the configured `start_period` and after
enough passing probes. If it shows `unhealthy`, inspect its logs:

```sh
docker compose logs --tail=100 indexer
docker compose logs --tail=100 frontend
```

## Prometheus configuration

`docker/prometheus/` contains only `alert.rules.yml`; no `prometheus.yml` is
committed. Load the rules file in your Prometheus configuration and scrape the
services' metrics endpoints:

```yaml
rule_files:
  - /etc/prometheus/rules/alert.rules.yml

scrape_configs:
  - job_name: stellarcred-frontend
    metrics_path: /api/metrics
    static_configs:
      - targets: ["frontend:3000"]
  - job_name: stellarcred-indexer
    metrics_path: /metrics
    static_configs:
      - targets: ["indexer:3001"]
```

Mount `docker/prometheus/alert.rules.yml` into the Prometheus container at
`/etc/prometheus/rules/alert.rules.yml`.

### Alert rules in `docker/prometheus/alert.rules.yml`

The group `stellarcred_alerts` defines four `critical` alerts:

```yaml
- alert: IndexerLagHigh
  for: 5m
  expr: stellarcred_indexer_ledgers_behind > 10
- alert: HighIssuanceFailureRate
  for: 5m
  expr: >-
    (sum(rate(stellarcred_issuance_failures_total[5m])) /
    sum(rate(stellarcred_issuance_attempts_total[5m]))) > 0.05
- alert: APIReadyFailing
  for: 1m
  expr: stellarcred_api_ready_status == 0
- alert: DemoIssuerKeyActiveInProduction
  for: 0m
  expr: stellarcred_demo_issuer_mode{env="production"} == 1
```

See `docs/ALERTING.md` for threshold tuning and Alertmanager routing.

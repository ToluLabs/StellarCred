# Penetration Testing Guide & API Gateway Fuzz Harness (#1096)

This guide defines the authorized scope, rules of engagement, local setup, security assessment checklist, and reproducible API gateway fuzzing workflow for **StellarCred**.

For vulnerability reporting contacts and SLA, see [SECURITY.md](../../SECURITY.md). For the full system threat model, see [docs/THREAT_MODEL.md](../THREAT_MODEL.md).

---

## 1. Rules of Engagement & Safe Harbor

Security researchers and auditors testing StellarCred **must** follow these rules:

1. **Test locally or against dedicated staging only.** Never run automated scanners, fuzzers, or high-volume load tests against public production deployments or third-party KYC/RPC providers (Stellar Horizon/Soroban RPC, Persona, Plaid).
2. **Respect rate limits and resource budgets.** Use the local fuzz harness (`scripts/fuzz-api-gateway.mjs`), which enforces a loopback-only default guard (`localhost`, `127.0.0.1`, `[::1]`) to prevent accidental production targeting.
3. **Zero PII exfiltration.** Never use real user identities or live production secrets during testing. Use synthetic test credentials and ephemeral local signing keys.
4. **Responsible disclosure.** Report confirmed findings privately to the security contact in [SECURITY.md](../../SECURITY.md) with reproduction steps, the exact fuzz seed/case index (if applicable), and impact assessment.

---

## 2. Testing Scope

### In-Scope API Gateways

| Gateway | Location | Key Endpoints | Primary Security Controls |
| --- | --- | --- | --- |
| **Frontend / Next.js API Gateway** | `frontend/app/api/*` | `/api/issue`, `/api/issue/batch`, `/api/witness`, `/api/persona/webhook`, `/api/persona/result`, `/api/plaid-balance`, `/api/sponsor`, `/api/admin/*`, `/api/export/*`, `/api/apps/*`, `/api/webhooks/issuance`, `/api/csp-report`, `/api/health`, `/api/ready` | Auth middleware (`_middleware.ts`), per-IP rate limiting, request schema validation, HMAC webhook verification, CSP enforcement, PII-free logging |
| **Indexer HTTP / GraphQL API** | `services/indexer/src/api.ts`, `graphql.ts` | `/health`, `/claims`, `/stats`, `/recent`, `/issuers/:issuer/stats`, `/apps`, `/apps/:id`, `/apps/submit`, `/integrity/status`, `/integrity/check`, `/webhooks/subscriptions` | `API_KEY` protection on write/admin routes, CORS allowlist (`cors.ts`), per-IP fixed-window rate limiting (`rate-limit.ts`), keyset cursor validation, SSRF-safe webhook target validation |

### Out of Scope

- Public Stellar testnet/mainnet infrastructure and third-party SaaS providers (Persona, Plaid, Vercel platform).
- Volumetric DDoS / network-layer flooding against hosted environments.
- Social engineering, phishing, or physical attacks against maintainers.

---

## 3. Local Test Environment Setup

Run the gateways locally against isolated test configuration before starting an assessment:

```bash
# 1. Start the Indexer API on localhost:4000 (SQLite local DB)
cd services/indexer
DB_DRIVER=sqlite API_KEY=local-test-api-key WEBHOOK_SIGNING_SECRET=local-test-secret npm run dev

# 2. Start the Frontend Next.js API gateway on localhost:3000
cd frontend
ISSUER_PRIVATE_KEY=<ephemeral-test-hex-key> pnpm dev
```

Verify both gateways respond on loopback before fuzzing:

```bash
curl -s http://127.0.0.1:3000/api/health
curl -s http://127.0.0.1:4000/health
```

---

## 4. API Gateway Security Assessment Checklist

### 4.1 Authentication & Authorization
- [ ] Protected routes (`/api/admin/*`, `/api/export/*`, `POST /integrity/check`, `/webhooks/subscriptions`) reject missing, empty, or malformed `Authorization` / `X-API-Key` headers with `401`/`403`.
- [ ] Constant-time comparison is used for API keys and webhook HMAC signatures.
- [ ] Unauthenticated callers cannot enumerate tenant data, audit logs, or webhook subscriptions.

### 4.2 Input Validation & Parsing Robustness
- [ ] Malformed JSON, truncated payloads, deeply nested objects, and non-object JSON primitives return `400` (never `500`).
- [ ] Type confusion (arrays/objects/numbers passed for string fields) and boundary values (`""`, `NaN`, negative numbers, `MAX_SAFE_INTEGER`, oversized strings) are rejected cleanly.
- [ ] Prototype-pollution keys (`__proto__`, `constructor`, `prototype`) in JSON bodies do not mutate server state or trigger unhandled exceptions.
- [ ] Unsupported HTTP methods return `405` and invalid `Content-Type` headers return `415` or `400`.
- [ ] Opaque pagination cursors (`/recent?cursor=...`) and Stellar public keys (`?wallet=G...`) fail closed with `400` on invalid encoding.

### 4.3 Error Handling & Information Leakage
- [ ] Error responses never leak stack traces (`at Object.`, file paths, `node_modules/`), raw SQL errors, or environment secrets (`ISSUER_PRIVATE_KEY`, `WEBHOOK_SIGNING_SECRET`, `API_KEY`).
- [ ] Responses declaring `Content-Type: application/json` always return valid JSON.
- [ ] KYC identity attributes are never echoed in error logs or telemetry endpoints.

### 4.4 Rate Limiting, CORS & Headers
- [ ] Exceeding request budgets returns `429 Too Many Requests` with a `Retry-After` header.
- [ ] Disallowed `Origin` headers are not reflected in `Access-Control-Allow-Origin`.
- [ ] Security headers (`Content-Security-Policy`, `X-Content-Type-Options`, `X-Frame-Options`) are present on gateway responses.

---

## 5. Reproducible API Gateway Fuzz Harness (`scripts/fuzz-api-gateway.mjs`)

StellarCred includes a zero-dependency, deterministic API gateway fuzzing harness designed for local security testing and CI regression checks.

### Features
- **Deterministic seeded generation** (`--seed <int>`): Every run produces an identical sequence of mutated HTTP requests across mutation classes (`malformed_json`, `type_confusion`, `boundary_length`, `header_and_method`, `proto_pollution_keys`, `cursor_and_pagination`).
- **Single-case replay** (`--case <index>`): Re-run a single failing request deterministically to verify a fix.
- **Loopback safety guard**: Refuses non-loopback URLs unless `--allow-remote` is explicitly provided for an authorized staging environment.
- **Automated invariant assertions**:
  - Flags any `5xx` status code (unhandled server error).
  - Scans response bodies for stack traces, SQL errors, or secret material leakage.
  - Verifies protected endpoints do not return `2xx` when sent unauthenticated or invalid credentials.
  - Validates JSON framing when `Content-Type: application/json` is returned.

### Usage

Fuzz the local Frontend API gateway (100 deterministic cases with seed `1337`):

```bash
node scripts/fuzz-api-gateway.mjs \
  --base-url http://127.0.0.1:3000 \
  --profile frontend \
  --seed 1337 \
  --iterations 100
```

Fuzz the local Indexer API gateway:

```bash
node scripts/fuzz-api-gateway.mjs \
  --base-url http://127.0.0.1:4000 \
  --profile indexer \
  --seed 1337 \
  --iterations 100
```

Replay a specific failing case (e.g., case `#14`) and write a JSON report:

```bash
node scripts/fuzz-api-gateway.mjs \
  --base-url http://127.0.0.1:3000 \
  --profile frontend \
  --seed 1337 \
  --iterations 100 \
  --case 14 \
  --json-out fuzz-report.json
```

### Exit Codes
- `0`: All fuzzed requests satisfied every security invariant.
- `1`: One or more invariant violations were detected (details printed to stdout/JSON report).
- `2`: Invalid CLI arguments or safety guard rejection (e.g., non-loopback URL without `--allow-remote`).

---

## 6. Running the Harness Unit Tests

The harness itself is verified deterministically against in-process mock gateways (both hardened and intentionally vulnerable) via:

```bash
node --test test/fuzz-api-gateway.test.js
```

---

## 7. Vulnerability Disclosure Report Template

When reporting a finding discovered via manual testing or the fuzz harness, include:

1. **Target & Version**: Gateway (`frontend` / `indexer`), commit SHA, and endpoint path.
2. **Reproducer**: Exact `node scripts/fuzz-api-gateway.mjs ... --seed <N> --case <K>` command or `curl` reproduction.
3. **Observed vs. Expected Behavior**: HTTP status code, sanitized response snippet, and violated invariant.
4. **Impact & Suggested Remediation**: Potential security impact and recommended fix.

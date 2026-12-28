# Frontend E2E flows

Deterministic Playwright tests for the core StellarCred frontend flows
(issue #743):

| Flow | Spec | What it covers |
| --- | --- | --- |
| Signup | `flows/onboarding-wallet.spec.ts` | First-run onboarding wizard: dismiss tour, connect wallet, issue demo credential, finish onboarding, credential appears on `/holder` |
| Login / auth | `flows/onboarding-wallet.spec.ts` | Signed-out guard on `/verify`, connect wallet to unlock the form, restore session on reload, log out by disconnecting |
| Wallet connection | `flows/onboarding-wallet.spec.ts` | Connect from `/holder` via the real wallet picker and replace preview data with seeded credentials |
| Transaction submission | `flows/transaction-submission.spec.ts` | Prove a seeded credential, pass preflight, sign with the wallet, submit `submit_proof`, confirm on-chain, persist tx hash |

StellarCred has no email/password accounts. A wallet connection **is** the
account session, so signup/login are tested through the onboarding wizard and
the wallet session lifecycle.

## Seeded test environment

Every test using `helpers/test.ts` gets an offline, deterministic environment:

- **Mock wallet** (`helpers/wallet.ts`): injects a `window.rabet` API that
  returns the fixed holder address and echoes signed transaction XDR. Tests
  still drive the real Stellar Wallets Kit picker and the real wallet-context
  restore/logout code.
- **Seeded state** (`helpers/fixtures.ts`, `seedBrowserState`): fixed wallet,
  issuer, contract IDs, clock (`2026-01-15T12:00:00Z`), and credentials are
  written to `localStorage` once before the app boots.
- **Mock Soroban RPC** (`helpers/rpc.ts`): intercepts JSON-RPC calls and answers
  with SDK-shaped XDR responses for latest ledger, account lookup, simulation,
  `sendTransaction`, and `getTransaction` (`SUCCESS`).
- **Stub prover worker** (`helpers/prover.ts`): replaces `window.Worker` with a
  stub that speaks the real `proof-protocol` messages and returns a fixed
  proof immediately. Real UltraHonk proving is covered separately by
  `e2e/browser-prover-e2e.spec.ts`.
- **API stubs** (`helpers/network.ts`): `/api/issuers` and `/api/issue` return
  fixtures without server-side network calls.

No Stellar testnet access or repository secrets are required.

## Run locally

Build the frontend once, then run the flow suite against the production server:

```bash
cd frontend
pnpm install --frozen-lockfile
# Build-time NEXT_PUBLIC_* values must be valid StrKey contract IDs; the same
# values are used by playwright.config.ts and CI.
NEXT_PUBLIC_PROOF_REGISTRY_ID=CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526 \
NEXT_PUBLIC_ISSUER_REGISTRY_ID=CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ \
NEXT_PUBLIC_CREDENTIAL_VERIFIER_ID=CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3 \
NEXT_PUBLIC_GATED_POOL_ID=CACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAINCW \
NEXT_PUBLIC_ISSUER_ADDRESS=GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF \
NEXT_PUBLIC_STELLAR_NETWORK=testnet \
NEXT_PUBLIC_RPC_URL=https://soroban-testnet.stellar.org \
pnpm build
pnpm test:e2e:flows
```

The Playwright config starts `next start` on port `3100` (override with
`PORT`) and supplies the same stub contract IDs at runtime. To test against an
already running server, set `PLAYWRIGHT_BASE_URL`.

On a fresh Linux machine, install Chromium once with
`pnpm exec playwright install --with-deps chromium`.

## CI

The `frontend-e2e` job in `.github/workflows/ci.yml` runs on every pull request
and push to `main`. It downloads the build artifact produced by the `frontend`
job, installs Chromium, and runs `e2e/flows` with `--project=chromium`. Reports
and failure traces/screenshots are uploaded as artifacts. Add more browser
projects in `playwright.config.ts` and extend the job matrix if needed.

## Notes

- The onboarding wizard now awaits credential persistence and updates its
  "credential issued" state as soon as `/api/issue` resolves, so the signup
  flow can advance to the next step without a reload.
- The wizard overlay sits below the Stellar Wallets Kit selector modal
  (`z-index: 900` vs `950/990`), so the wallet picker is not hidden when it
  opens from onboarding.
- Build-time `NEXT_PUBLIC_*` contract IDs used by CI and Playwright are valid
  StrKey contract IDs (see `E2E_CONTRACT_IDS`), so client-side `Contract` /
  `Address` parsing behaves like production.

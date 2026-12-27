# Release Checklist

This checklist covers every repeatable step for cutting a StellarCred release,
whether that is a new SDK version, a contract deployment, or both. Work through
each section in order. All boxes must be checked before the release tag is
pushed.

---

## 1. Pre-release verification

### 1.1 CI status

- [ ] The `main` branch CI workflow (`ci.yml`) is green — zero test failures,
      zero lint/formatting warnings, zero broken builds.
- [ ] The Contracts CI workflow (`contracts-ci.yml`) is green.
- [ ] The Reproducible Build workflow (`reproducible-build.yml`) passes both
      Layer 1 (container vs container) and Layer 2 (host vs container) for the
      release commit. Download the `wasm-hashes-<commit>` artifact and keep it
      for the deployment record.
- [ ] No open security advisories from `cargo deny check` or the Dependency
      Review workflow.

### 1.2 Mainnet-blocker review

- [ ] Confirm every issue tracked as a mainnet blocker in `ROADMAP.md` §1 is
      closed and its regression coverage is present.
- [ ] Re-read `docs/LIMITATIONS.md` and confirm nothing in the release widens
      any stated limitation without a corresponding update to that document.

### 1.3 Full test suite

Run all test suites locally and confirm they are clean:

```bash
make test-contracts    # cargo test across the Soroban workspace
make lint-contracts    # clippy -D warnings
make test-frontend     # Next.js + SDK unit tests
make lint-frontend     # ESLint
make test-indexer      # Jest indexer suite
make fmt               # rustfmt + Prettier — must report no diff
```

- [ ] `make test-contracts` exits 0.
- [ ] `make lint-contracts` exits 0 (zero warnings).
- [ ] `make test-frontend` exits 0.
- [ ] `make lint-frontend` exits 0.
- [ ] `make test-indexer` exits 0.
- [ ] `make fmt` reports no uncommitted diff.

### 1.4 Circuit verification keys

- [ ] Run `./scripts/verify-vks.sh check` — all VK hashes match the checked-in
      vectors in `circuits/testvectors/*.json`.
- [ ] If any circuit changed since the last release, the new VK hashes and
      proof artifacts are committed and the testvectors are regenerated with the
      pinned Noir `1.0.0-beta.9` / Barretenberg `0.87.0` toolchain.

### 1.5 API reference

- [ ] Run `make check-api-reference` — `docs/PROOF_REGISTRY_API.md` matches the
      contract source.

---

## 2. Changelog and version bump

- [ ] Decide the new version number following [Semantic Versioning](https://semver.org):
  - **PATCH** — bug fixes, documentation only.
  - **MINOR** — backward-compatible features.
  - **MAJOR** — breaking changes to the SDK public API or on-chain ABI.
- [ ] Update the version in `frontend/packages/sdk/package.json`.
- [ ] Run `make build-frontend` to confirm the version resolves cleanly.
- [ ] The release workflow auto-generates `CHANGELOG.md` via
      `conventional-changelog` on tag push. Verify the commit history since the
      last tag uses [Conventional Commits](https://www.conventionalcommits.org)
      so the generated log is accurate. Fix any missing or malformed commit
      messages now, before tagging.
- [ ] If the release includes contract changes, add a versioned section to
      `DEPLOYMENTS.md` with the source commit SHA and the expected WASM SHA-256
      hashes from the `wasm-hashes-<commit>` CI artifact.

---

## 3. Tagging

- [ ] On a clean, up-to-date `main` branch, create an annotated tag:

  ```bash
  git tag -a v<VERSION> -m "Release v<VERSION>"
  ```

- [ ] Verify the tag points to the correct commit:

  ```bash
  git log --oneline -1 v<VERSION>
  ```

- [ ] Push the tag — this triggers the Release workflow:

  ```bash
  git push origin v<VERSION>
  ```

- [ ] Confirm the Release workflow (`release.yml`) completes successfully:
  - Changelog committed back to `main`.
  - GitHub Release created with the extracted release notes.
  - `@stellarcred/sdk` published to npm.

---

## 4. Contract deployment (contract releases only)

Skip this section for SDK-only releases.

- [ ] Build the reproducible WASM using the Docker path in
      `docs/REPRODUCIBLE_BUILDS.md` Option A.
- [ ] Compare your local SHA-256 hashes against the `wasm-hashes-<commit>` CI
      artifact. They must match exactly.
- [ ] Deploy to **testnet** first:

  ```bash
  ./scripts/deploy.sh --network testnet
  ```

- [ ] Run the post-deployment smoke checks (§5) on testnet.
- [ ] Record testnet contract IDs and WASM hashes in a new versioned section of
      `DEPLOYMENTS.md`.
- [ ] Deploy to **mainnet**:

  ```bash
  ./scripts/deploy.sh --network mainnet
  ```

- [ ] Record mainnet contract IDs and WASM hashes in `DEPLOYMENTS.md`.
- [ ] Verify on-chain hashes match your local artifacts:

  ```bash
  ./scripts/verify-wasm.sh --network mainnet
  ```

- [ ] Commit the updated `DEPLOYMENTS.md` to `main`.

---

## 5. Post-release smoke checks

### 5.1 SDK

- [ ] Install the published package in a clean project and confirm the basic
      import resolves:

  ```bash
  npm install @stellarcred/sdk@<VERSION>
  node -e "const sdk = require('@stellarcred/sdk'); console.log(sdk)"
  ```

- [ ] Run the canonical integration example against testnet:

  ```bash
  make test-example
  ```

### 5.2 Contracts (if deployed)

- [ ] Call `is_verified` and `check_claim` on the new testnet deployment with a
      known-good proof fixture and confirm both return expected values.
- [ ] Verify the on-chain WASM hash matches the published value using
      `./scripts/verify-wasm.sh --network testnet`.

### 5.3 Indexer

- [ ] Confirm the indexer picks up events from the new contract IDs if they
      changed. Update the contract ID configuration in `services/indexer/` if
      needed and redeploy the indexer.

---

## 6. Post-release housekeeping

- [ ] Announce the release in the project's communication channels, linking the
      GitHub Release page.
- [ ] Close the milestone for this release on GitHub (if one exists).
- [ ] Open a follow-up issue for any known limitations or deferred items
      identified during the release cut.
- [ ] Update `ROADMAP.md` to reflect the shipped work and re-prioritize the
      next iteration.

---

## Reference

| Document | Purpose |
| --- | --- |
| `CHANGELOG.md` | Auto-generated per-release history |
| `DEPLOYMENTS.md` | On-chain contract IDs and WASM hashes |
| `docs/REPRODUCIBLE_BUILDS.md` | How to verify WASM byte-identity |
| `docs/LIMITATIONS.md` | What StellarCred does and does not guarantee |
| `ROADMAP.md` | Issue prioritization and mainnet blockers |
| `CONTRIBUTING.md` | Development environment setup |
| `SECURITY.md` | Vulnerability reporting |
| `.github/workflows/release.yml` | Automated release pipeline |

<!-- cspell:ignore serde RUSTSEC dalek -->

# Issue #1399: CI and dependency status

This note records the status of the items reviewed for [ToluLabs/StellarCred#1399](https://github.com/ToluLabs/StellarCred/issues/1399).

## Changes already present on upstream `main`

The following items were verified as already present on the upstream default branch during this review:

- The issuer registry implementation changes associated with the issue.
- The ESLint plugin registration/configuration correction.
- The conventional-commit workflow validation changes.
- The `serde_json` lockfile update to version `1.0.157`, which addresses the reviewed serde_json advisories.

Because these changes are already on `main`, this pull request does not re-implement them.

## Remaining RustSec exceptions

The current `.cargo/audit.toml` documents two crypto-related advisories:

- `RUSTSEC-2026-0387` affecting the pinned `crypto-bigint` dependency chain.
- `RUSTSEC-2026-0620` affecting the pinned `curve25519-dalek` dependency chain.

The existing audit configuration explains that these versions are pulled in by the current Soroban SDK host-runtime dependency chain. A safe remediation requires a compatible SDK/dependency upgrade rather than an isolated lockfile override. Any such upgrade should be accompanied by the project's Rust tests and CI checks.

## Scope of this pull request

This is a documentation-only status clarification. It does not change application code, dependency versions, or audit policy, and it should not be treated as resolving the remaining crypto advisories.

## Validation

- Reviewed the relevant files and dependency configuration on upstream `main`.
- Full Rust test execution and CI were not independently run as part of this documentation change.

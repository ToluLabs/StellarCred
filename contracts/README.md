# Soroban Contracts

This directory contains the Rust Soroban smart contract crates for StellarCred:

- `credential_verifier` — verifies zero-knowledge credential proofs against registered verification keys.
- `gated_pool` — example gated pool contract integrating with proof verification.
- `issuer_registry` — manages trusted credential issuers and public keys.
- `proof_registry` — stores and manages verified proof records, revocations, and claims.
- `test_support` — host-only test harness excluded from `default-members` in the root `Cargo.toml`.

## Quick Reference (Run from Repo Root)

Run the following commands from the repository root to format, lint, and test all Soroban crates:

```bash
# Check formatting across all workspace crates (including test_support)
cargo fmt --all --check

# Auto-format all workspace crates
cargo fmt --all

# Run Clippy across all workspace crates and targets with warnings as errors
cargo clippy --workspace --all-targets -- -D warnings

# Run Clippy with Cargo.lock enforcement (mirrors Contracts Lint CI)
cargo clippy --workspace --all-targets --locked -- -D warnings

# Run contract unit and snapshot tests (default workspace members)
cargo test --locked

# Run tests across every workspace crate, including test_support
cargo test --workspace --locked
```

## Combined Pre-Push Check

To run formatting, linting, and tests in a single command from the repository root:

```bash
cargo fmt --all --check \
  && cargo clippy --workspace --all-targets --locked -- -D warnings \
  && cargo test --locked
```

## Build WASM Artifacts

To compile the deployable Soroban contracts for the WASM target:

```bash
cargo build --release --target wasm32v1-none --locked
```

## Makefile Shortcuts

The root `Makefile` wraps the same commands:

| Target | Equivalent Command |
| --- | --- |
| `make fmt` | `cargo fmt --all --check` |
| `make lint-contracts` | `cargo clippy --workspace --all-targets -- -D warnings` |
| `make test-contracts` | `cargo test --workspace --locked` |
| `make build-contracts` | `cargo build --release --target wasm32v1-none --locked` |

# Soroban resource limits (worst case)

A transaction that works for one small proof can still be rejected for another
supported input. Soroban meters CPU instructions, memory, ledger entries and
ledger bytes per transaction and fails the whole transaction when any limit is
crossed. `contracts/test_support/tests/worst_case_resources.rs` builds the
largest supported input for **every** contract entry point, runs it through the
real contracts and the real UltraHonk verifier, and asserts the metered
resources stay under a ceiling documented here.

## How to run it

```sh
cargo test -p test_support --test worst_case_resources -- --nocapture
```

It also runs as part of `cargo test --locked`, and as the dedicated
**Soroban resource limits** job in `.github/workflows/contracts-ci.yml`, which
publishes a table to the job summary (`scripts/resource-report.sh`).

## Network limits

The host enforces the mainnet per-transaction limits for every call in the suite
(`InvocationResourceLimits::mainnet()`), so a call that crosses one fails
outright. Values come from the pinned `soroban-sdk` and move when the SDK or
the network settings do.

| Resource | Mainnet limit |
| --- | --- |
| CPU instructions | 600,000,000 |
| Memory | 41,943,040 B |
| Ledger entries read | 100 |
| Ledger entries written | 50 |
| Ledger bytes written | 132,096 B |
| Contract events | 16,384 B |
| Transaction size | 132,096 B |

Transaction size is checked from the XDR-encoded invocation arguments plus an
8 KiB allowance for the envelope, footprint, auth entries and signatures.

## Supported maxima

Where a contract caps an input, the suite uses the cap. Where it does not, the
suite promises a maximum and the ceiling covers it. Raising one of these
without recalibrating fails the build.

| Input | Maximum | Source |
| --- | --- | --- |
| Proof | 14,592 B (real UltraHonk proof, every circuit) | `fixtures/<circuit>/proof` |
| Public inputs | up to 4,256 B (aggregate) | `fixtures/aggregate/public_inputs` |
| Verification key | 1,760 B | `fixtures/<circuit>/vk` |
| Proofs per `submit_proofs` batch | 5 | `MAX_BATCH_SIZE`, `proof_registry` |
| Credentials per aggregate proof | 2 | `aggregate_proof` circuit |
| Retained issuer keys | 8 (rotation measured with 7 held) | `MAX_RETIRED_KEYS`, `issuer_registry` |
| Issuer metadata | 64 / 256 / 256 chars (name / url / logo) | `issuer_registry` |
| `get_issuers_page` page | 20 | `MAX_PAGE_SIZE` |
| Credential types per issuer | 128 (no contract cap) | suite promise |
| Registered issuers | 500 (no contract cap) | suite promise |
| VK timelock signers | 50, all required (no contract cap) | suite promise |
| `trusted_issuers` filter | 50 (no contract cap) | suite promise |
| Proofs per `batch_verify` call | 5 (no contract cap) | suite promise |
| Partner fee tiers | 16 | `MAX_FEE_TIERS`, `proof_registry` |
| Presentation nonce | 32 B, full entropy | `MIN_NONCE_BYTES`, `proof_registry` |
| `derive_storage_key` fields | 256 B each (no contract cap) | suite promise |
| Trust-update rationale / rejection reason | 256 chars | `MAX_RATIONALE_LEN`, `issuer_registry` |

Inputs with no contract cap are the ones to watch: `get_issuers`, a very wide
issuer, or a very large signer set grow linearly. Adding an on-chain cap is the
durable fix if a deployment needs to go beyond the promised maxima.

## Heaviest entry points

Measured worst cases, with percent of the mainnet limit. The full table is in
every CI run's job summary.

| Entry point | Instructions | Memory | Reads | Writes | Write bytes | Events | Args |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `proof_registry::submit_proofs` | 324.8M (54%) | 18.0 MB (43%) | 35 (35%) | 6 (12%) | 1932 B | 1456 B | 95772 B |
| `proof_registry::submit_aggregate_proof` | 68.7M (11%) | 3.4 MB (8%) | 12 (12%) | 3 (6%) | 808 B | 576 B | 19080 B |
| `proof_registry::estimate_proof_resources` | 68.4M (11%) | 3.3 MB (8%) | 8 (8%) | 0 (0%) | 0 B | 0 B | 19080 B |
| `credential_verifier::verify_proof[aggregate]` | 68.1M (11%) | 3.2 MB (8%) | 4 (4%) | 0 (0%) | 0 B | 0 B | 18900 B |
| `proof_registry::submit_proof[jurisdiction]` | 64.0M (11%) | 3.0 MB (7%) | 11 (11%) | 2 (4%) | 444 B | 296 B | 17104 B |
| `credential_verifier::verify_proof[jurisdiction]` | 63.6M (11%) | 2.9 MB (7%) | 4 (4%) | 0 (0%) | 0 B | 0 B | 17012 B |
| `proof_registry::submit_proof[employment]` | 63.5M (11%) | 2.9 MB (7%) | 11 (11%) | 2 (4%) | 452 B | 296 B | 16848 B |
| `proof_registry::submit_proof[range]` | 63.5M (11%) | 2.9 MB (7%) | 11 (11%) | 2 (4%) | 440 B | 292 B | 16876 B |
| `proof_registry::submit_proof[funds]` | 63.5M (11%) | 2.9 MB (7%) | 11 (11%) | 2 (4%) | 448 B | 292 B | 16844 B |
| `proof_registry::submit_proof[age]` | 63.5M (11%) | 2.9 MB (7%) | 11 (11%) | 2 (4%) | 444 B | 288 B | 16872 B |
| `proof_registry::submit_proof[income]` | 63.5M (11%) | 2.9 MB (7%) | 11 (11%) | 2 (4%) | 448 B | 292 B | 16844 B |
| `proof_registry::submit_proof_with_nullifier` | 63.5M (11%) | 2.9 MB (7%) | 12 (12%) | 3 (6%) | 612 B | 544 B | 16888 B |

`submit_proofs` (a full batch of five real proofs) is the one to keep an eye
on: about 325M instructions (54% of the limit) and a ~96 kB argument payload
(about 72% of the transaction size limit with the envelope allowance). Everything
else is a single verification, at roughly 11% of the instruction limit.

## Ceilings

Each entry point has a row in `CEILINGS` in the test file: instructions,
memory, entries read and written, bytes written, event bytes and argument
bytes. A ceiling is the measured worst case plus 25%, so a regression fails the
suite well before it reaches a network limit. A failure names the metric, the
value and the percentage over:

```
proof_registry::submit_proofs exceeded its documented resource ceiling:
  instructions: 324722579 > ceiling 200000000 (+62.4%)
```

### Updating a ceiling

If growth is intended (a new check, a larger supported input):

1. `RESOURCE_CALIBRATE=1 cargo test -p test_support --test worst_case_resources -- --nocapture --test-threads=1`
2. Copy the `CEILING` lines it prints into `CEILINGS`.
3. Update the supported maxima and the table above.

### Coverage

`every_entry_point_is_measured_at_worst_case` scans each contract's
`#[contractimpl]` block and fails if an entry point has no measurement, so a new
function cannot ship without a worst-case scenario. Two are excluded, with the
reason in the test: `__constructor` (runs once at deployment) and `upgrade`
(needs an uploaded WASM, which the host-native harness cannot install).

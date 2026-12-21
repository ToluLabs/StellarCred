# Circuits Overview

Comparison reference for the 11 zero-knowledge circuits in `StellarCred`, summarizing purpose, private inputs, public inputs, and fixture directories.

## Comparison Table

| Circuit | Purpose | Private Inputs | Public Inputs | Fixture Folder |
| --- | --- | --- | --- | --- |
| `age_over` | Prove holder age meets or exceeds a threshold | Birthdate, salt | `threshold_years`, `commitment`, `nullifier` | `fixtures/age_over/` |
| `kyc_status` | Prove active KYC attestation from an issuer | Attestation payload, signature | `issuer_pubkey`, `claim_hash`, `expiry` | `fixtures/kyc_status/` |
| `sanctions_clear` | Prove absence from a sanctions list | Account identifier, Merkle path | `list_root`, `nullifier`, `epoch` | `fixtures/sanctions_clear/` |
| `balance_gte` | Prove wallet/account balance meets a minimum | Balance, blinding factor | `min_balance`, `asset_id`, `commitment` | `fixtures/balance_gte/` |
| `income_gte` | Prove verified income meets a threshold | Income record, proof salt | `min_income`, `period`, `commitment` | `fixtures/income_gte/` |
| `residency` | Prove jurisdiction membership or exclusion | Country code, document witness | `region_set_root`, `nullifier` | `fixtures/residency/` |
| `accreditation` | Prove accredited investor status | Qualification token, witness | `registry_root`, `expiry`, `nullifier` | `fixtures/accreditation/` |
| `uniqueness` | Prove one-person-one-proof without linking identity | Biometric/ID secret, nonce | `scope_id`, `nullifier_hash` | `fixtures/uniqueness/` |
| `membership` | Prove membership in an allowlisted cohort | Member secret, Merkle siblings | `cohort_root`, `nullifier` | `fixtures/membership/` |
| `tx_history` | Prove minimum settled activity count | Activity records, witness | `min_count`, `window_root`, `nullifier` | `fixtures/tx_history/` |
| `issuer_binding` | Bind a credential proof to a specific wallet | Holder secret, signing key | `wallet_pubkey`, `claim_id`, `nullifier` | `fixtures/issuer_binding/` |

## Selection Guidance

- **Threshold checks (`age_over`, `balance_gte`, `income_gte`):** Prefer these when a verifier needs a bound rather than an exact figure.
- **Set and registry checks (`kyc_status`, `sanctions_clear`, `membership`, `accreditation`):** Align `issuer_pubkey` or Merkle roots with the registry policy in `ProofRegistry`.
- **Anti-sybil and binding (`uniqueness`, `issuer_binding`):** Pair nullifiers with domain separation so proofs cannot be replayed across apps.

## Verification

1. Confirm all 11 circuit names, signal names, and fixture folder paths match `circuits/` in `ToluLabs/StellarCred`.
2. Run Markdown lint on the guide:

```bash
npx markdownlint-cli2 docs/circuits-overview.md
# StellarCred Contract Events Schema

This document authoritatively specifies every event emitted by StellarCred's Soroban contracts, their exact topic structure, payload data types, emission triggers, and stability guarantees for off-chain indexers and protocol integrators.

> **Canonical location: `docs/EVENTS.md`.** There is exactly one copy of this
> specification in the repository, and it is this file. There is no root-level
> `EVENTS.md`; if a link or comment points at one, it is stale — fix the
> reference rather than restoring the file.

---

## Architecture & Topic Convention

All StellarCred contract events follow a deterministic, structured topic tuple convention:

```text
( contract: Symbol, action: Symbol[, credential_type: Symbol] )
```

### Topic Structure

| Topic Index | Field | Type | Description |
|---|---|---|---|
| `topics[0]` | `contract` | `Symbol` | Contract identifier: `"proof_reg"`, `"iss_reg"`, `"cred_ver"`, or `"gate_pool"`. |
| `topics[1]` | `action` | `Symbol` | Operation verb describing the event action (e.g. `"submitted"`, `"revoked"`, `"paused"`, `"unpaused"`, `"register"`, `"vk_set"`, `"vk_pruned"`, `"deposit"`, `"withdraw"`). |
| `topics[2]` | `credential_type` | `Symbol` | *(Optional)* The credential type involved (e.g. `"kyc"`, `"age"`, `"income"`, `"funds"`, `"jurisdiction"`, `"accreditation"`, `"employment"`). Included for credential-scoped events; omitted (tuple length 2) for system- or global-scoped events. |

### Payload Serialization

Structured event data payloads are typed `#[contracttype]` structs serialized using Soroban's canonical XDR encoding. The admin proposal/acceptance events intentionally carry an `Address` directly, and proposal cancellation carries the unit value `()`. Payloads can be decoded deterministically using `@stellar/stellar-sdk`'s `scValToNative` or standard XDR deserializers.

---

## Complete Event Catalog

| Contract | Event | Topics Tuple | Payload Struct | Emitting Method(s) | Authorization |
|---|---|---|---|---|---|
| `ProofRegistry` | `submitted` | `("proof_reg", "submitted", <credential_type>)` | `EventProofSubmitted` | `submit_proof`, `submit_proofs`, `submit_aggregate_proof` | Holder |
| `ProofRegistry` | `revoked` | `("proof_reg", "revoked", <credential_type>)` | `EventProofRevoked` | `revoke` | Issuer |
| `ProofRegistry` | `rev_page` | `("proof_reg", "rev_page")` | `EventRevocationPageQueried` | `get_revocations_page` | Anyone |
| `ProofRegistry` | `paused` | `("proof_reg", "paused")` | `EventPaused` | `pause` | Pauser role |
| `ProofRegistry` | `unpaused` | `("proof_reg", "unpaused")` | `EventUnpaused` | `unpause` | Pauser role |
| `ProofRegistry` | `adm_prop` | `("proof_reg", "adm_prop")` | `Address` | `propose_admin` | Admin |
| `ProofRegistry` | `adm_acc` | `("proof_reg", "adm_acc")` | `Address` | `accept_admin` | Pending admin |
| `ProofRegistry` | `adm_canc` | `("proof_reg", "adm_canc")` | `()` | `cancel_admin_proposal` | Admin |
| `ProofRegistry` | `self_rev` | `("proof_reg", "self_rev", <credential_type>)` | `EventHolderRevoked` | `revoke_proof`, `revoke_all` | Holder |
| `ProofRegistry` | `nullifier` | `("proof_reg", "nullifier")` | `EventNullifierUsed` | `record_nullifier`, `submit_proof_with_nullifier` | Caller |
| `ProofRegistry` | `dlg_grant` | `("proof_reg", "dlg_grant", <credential_type>)` | `EventVerificationGranted` | `grant_verification` | Holder |
| `ProofRegistry` | `dlg_revok` | `("proof_reg", "dlg_revok", <credential_type>)` | `EventVerificationRevoked` | `revoke_verification` | Holder |
| `ProofRegistry` | `upgraded` | `("proof_reg", "upgraded")` | `EventContractUpgraded` | `upgrade` | Upgrader role |
| `IssuerRegistry` | `register` | `("iss_reg", "register")` | `EventIssuerRegistered` | `register_issuer` | Admin |
| `IssuerRegistry` | `revoked` | `("iss_reg", "revoked")` | `EventIssuerRevoked` | `revoke_issuer` | Admin |
| `IssuerRegistry` | `key_rot` | `("iss_reg", "key_rot")` | `EventIssuerKeyRotated` | `rotate_issuer_key` | Admin |
| `IssuerRegistry` | `key_revk` | `("iss_reg", "key_revk")` | `EventIssuerKeyRevoked` | `revoke_issuer_key` | Admin |
| `IssuerRegistry` | `adm_prop` | `("iss_reg", "adm_prop")` | `Address` | `propose_admin` | Admin |
| `IssuerRegistry` | `adm_acc` | `("iss_reg", "adm_acc")` | `Address` | `accept_admin` | Pending admin |
| `IssuerRegistry` | `adm_canc` | `("iss_reg", "adm_canc")` | `()` | `cancel_admin_proposal` | Admin |
| `CredentialVerifier` | `vk_set` | `("cred_ver", "vk_set", <credential_type>)` | `EventVkSet` | `set_vk` | Admin |
| `CredentialVerifier` | `vk_pruned` | `("cred_ver", "vk_pruned", <credential_type>)` | `EventVkPruned` | `prune_version` | Admin |
| `CredentialVerifier` | `adm_prop` | `("cred_ver", "adm_prop")` | `Address` | `propose_admin` | Admin |
| `CredentialVerifier` | `adm_acc` | `("cred_ver", "adm_acc")` | `Address` | `accept_admin` | Pending admin |
| `CredentialVerifier` | `adm_canc` | `("cred_ver", "adm_canc")` | `()` | `cancel_admin_proposal` | Admin |
| `CredentialVerifier` | `upgraded` | `("cred_ver", "upgraded")` | `EventContractUpgraded` | `upgrade` | Admin |
| `ProofRegistry` | `fee_cfg` | `("proof_reg", "fee_cfg")` | `EventFeeConfigUpdated` | `set_fee_config` | Admin |
| `ProofRegistry` | `fee_rec` | `("proof_reg", "fee_rec", <partner>)` | `EventPartnerVerificationRecorded` | `submit_proof` | Caller |
| `ProofRegistry` | `rebate` | `("proof_reg", "rebate", <partner>)` | `EventRebateClaimed` | `claim_rebate` | Caller |
| `IssuerRegistry` | `trust_prop` | `("iss_reg", "trust_prop")` | `(proposer: Address, action: TrustAction, proposed_at: u64)` | `propose_trust_update` | Admin |
| `IssuerRegistry` | `trust_appr` | `("iss_reg", "trust_appr")` | `(approver: Address, action: TrustAction, approved_at: u64)` | `approve_trust_update` | Admin (≠ proposer) |
| `IssuerRegistry` | `trust_canc` | `("iss_reg", "trust_canc")` | `()` | `cancel_trust_update` | Admin |
| `IssuerRegistry` | `trust_rej` | `("iss_reg", "trust_rej")` | `String` | `reject_trust_update` | Admin |
| `CredentialVerifier` | `tl_cfg` | `("cred_ver", "tl_cfg")` | `EventVkTimelockConfigured` | `configure_vk_timelock` | Admin |
| `CredentialVerifier` | `vk_prop` | `("cred_ver", "vk_prop", <credential_type>)` | `EventVkProposed` | `propose_vk_update` | Signer |
| `CredentialVerifier` | `vk_appr` | `("cred_ver", "vk_appr", <credential_type>)` | `EventVkApproved` | `approve_vk_update` | Signer |
| `CredentialVerifier` | `vk_canc` | `("cred_ver", "vk_canc", <credential_type>)` | `EventVkCancelled` | `cancel_vk_proposal` | Signer/Admin |
| `CredentialVerifier` | `rot_prop` | `("cred_ver", "rot_prop", <rotation_id>)` | `EventVerifierRotationProposed` | `propose_admin` | Admin |
| `CredentialVerifier` | `rot_appr` | `("cred_ver", "rot_appr", <rotation_id>)` | `EventVerifierRotationApproved` | `accept_admin` | Pending admin |
| `CredentialVerifier` | `rot_enac` | `("cred_ver", "rot_enac", <rotation_id>)` | `EventVerifierRotationEnacted` | `accept_admin` | Pending admin |
| `GatedPool` | `deposit` | `("gate_pool", "deposit")` | `EventDeposit` | `deposit` | Caller |
| `GatedPool` | `withdraw` | `("gate_pool", "withdraw")` | `EventWithdraw` | `withdraw` | Caller |

---

## Contract Event Specifications

### 1. ProofRegistry (`contract = "proof_reg"`)

#### `proof_reg.submitted` — Proof Verified and Stored

Emitted when a zero-knowledge proof is cryptographically verified against the registered issuer's public key and cached in persistent storage.

- **Topics:** `("proof_reg", "submitted", <credential_type>)`
  - `topics[0]`: `symbol_short!("proof_reg")` (`Symbol("proof_reg")`)
  - `topics[1]`: `symbol_short!("submitted")` (`Symbol("submitted")`)
  - `topics[2]`: `<credential_type>` (`Symbol`)
- **Payload (`EventProofSubmitted`):**
  ```rust
  pub struct EventProofSubmitted {
      pub holder: Address,
      pub issuer: Address,
      pub verified_at: u64,
      pub expiry: u64,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `holder` | `Address` | Stellar address of the credential holder whose proof was verified. |
  | `issuer` | `Address` | Address of the registered issuer that signed the credential commitment. |
  | `verified_at` | `u64` | Ledger timestamp (seconds) when the proof was verified and recorded. |
  | `expiry` | `u64` | Ledger timestamp (seconds) when the cached proof expires. |
- **When it fires:**
  - `submit_proof`: Emitted once on successful verification and storage.
  - `submit_proofs` (batch): Emitted once for each valid proof entry in the batch after all entries succeed.
  - `submit_aggregate_proof`: Emitted once for each credential type proved in the aggregate proof.

---

#### `proof_reg.revoked` — Issuer Revocation

Emitted when a trusted issuer explicitly revokes a holder's cached proof for a credential type.

- **Topics:** `("proof_reg", "revoked", <credential_type>)`
  - `topics[0]`: `symbol_short!("proof_reg")` (`Symbol("proof_reg")`)
  - `topics[1]`: `symbol_short!("revoked")` (`Symbol("revoked")`)
  - `topics[2]`: `<credential_type>` (`Symbol`)
- **Payload (`EventProofRevoked`):**
  ```rust
  pub struct EventProofRevoked {
      pub holder: Address,
      pub issuer: Address,
      pub revoked_at: u64,
      pub reason: RevocationReason,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `holder` | `Address` | Stellar address of the holder whose proof was revoked. |
  | `issuer` | `Address` | Address of the registered issuer executing the revocation. |
  | `revoked_at` | `u64` | Ledger timestamp (seconds) when the revocation was executed. |
| `reason` | `RevocationReason` | Issuer-supplied reason: `Expired = 0`, `Superseded = 1`, `Fraud = 2`, `UserRequest = 3`, or `Other = 4`. |
- **When it fires:**
  - `revoke(issuer, holder, credential_type)`: Emitted when the registered issuer marks the proof record as revoked.

#### `proof_reg.rev_page` — Paginated Revocation Query

Emitted when a client queries a paginated slice of the on-chain revocation registry.

- **Topics:** `("proof_reg", "rev_page")`
  - `topics[0]`: `symbol_short!("proof_reg")` (`Symbol("proof_reg")`)
  - `topics[1]`: `symbol_short!("rev_page")` (`Symbol("rev_page")`)
- **Payload (`EventRevocationPageQueried`):**
  ```rust
  pub struct EventRevocationPageQueried {
      pub start: u32,
      pub limit: u32,
      pub count: u32,
      pub total: u32,
      pub next_cursor: Option<u32>,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `start` | `u32` | Zero-based start cursor requested. |
  | `limit` | `u32` | Effective page size limit applied. |
  | `count` | `u32` | Number of revocation entries returned in the page. |
  | `total` | `u32` | Total number of revoked credentials in the registry. |
  | `next_cursor` | `Option<u32>` | Next cursor to query, or `None` if no more pages exist. |
- **When it fires:**
  - `get_revocations_page(start, limit)`: Emitted on every paginated query to provide verifiable metadata for pagination progress.

#### `proof_reg.self_rev` — Holder Self-Revocation

Emitted when a holder removes one or all of their cached proofs.

- **Topics:** `("proof_reg", "self_rev", <credential_type>)`
- **Payload (`EventHolderRevoked`):**
  ```rust
  pub struct EventHolderRevoked {
      pub holder: Address,
      pub revoked_at: u64,
      pub reason: RevocationReason,
  }
  ```
- **When it fires:**
  - `revoke_proof`: Emitted when the holder removes an existing proof.
  - `revoke_all`: Emitted once for each existing proof removed.

---

`RevocationReason` is a `#[contracttype]` enum serialized as `ScVal::U32`. Holder self-revocation records `UserRequest = 3`.

---

#### `proof_reg.nullifier` — Application Nullifier Recorded

Emitted when a caller records a previously unused nullifier for an application context. Recording the same pair again reverts.

- **Topics:** `("proof_reg", "nullifier")`
- **Payload (`EventNullifierUsed`):**
  ```rust
  pub struct EventNullifierUsed {
      pub app_context: BytesN<32>,
      pub nullifier: BytesN<32>,
      pub recorded_at: u64,
  }
  ```
- **When it fires:**
  - `record_nullifier`: Records the nullifier while submissions are unpaused.
  - `submit_proof_with_nullifier`: Emitted once before the nested proof submission event.

---

#### `proof_reg.dlg_grant` — Delegated Verification Granted

Emitted when a holder grants a verifier time-bounded delegated read access for one credential type.

- **Topics:** `("proof_reg", "dlg_grant", <credential_type>)`
- **Payload (`EventVerificationGranted`):**
  ```rust
  pub struct EventVerificationGranted {
      pub holder: Address,
      pub verifier: Address,
      pub expiry: u64,
  }
  ```
- **When it fires:**
  - `grant_verification`: Stores or overwrites the delegation expiry after holder authorization.

---

#### `proof_reg.dlg_revok` — Delegated Verification Revoked

Emitted when a holder removes a verifier's delegated access.

- **Topics:** `("proof_reg", "dlg_revok", <credential_type>)`
- **Payload (`EventVerificationRevoked`):**
  ```rust
  pub struct EventVerificationRevoked {
      pub holder: Address,
      pub verifier: Address,
  }
  ```
- **When it fires:**
  - `revoke_verification`: Emitted after holder authorization, including when no delegation existed.

---

#### `proof_reg.upgraded` — ProofRegistry Upgraded

Emitted when an upgrader-role holder replaces the contract WASM. The event is published before the host function updates the bytecode, so a failed upgrade rolls the event back.

- **Topics:** `("proof_reg", "upgraded")`
- **Payload (`EventContractUpgraded`):**
  ```rust
  pub struct EventContractUpgraded {
      pub admin: Address,
      pub new_wasm_hash: BytesN<32>,
      pub upgraded_at: u64,
      pub from_version: u32,
      pub to_version: u32,
  }
  ```
  `admin` is the address holding the `upgrader` role. Versions use `major * 1_000_000 + minor * 1_000 + patch`.
- **When it fires:**
  - `upgrade`: Authorized contract bytecode replacement succeeds.

---

#### `proof_reg.paused` — Submissions Paused

Emitted when protocol administration pauses new proof submissions.

- **Topics:** `("proof_reg", "paused")`
  - `topics[0]`: `symbol_short!("proof_reg")` (`Symbol("proof_reg")`)
  - `topics[1]`: `symbol_short!("paused")` (`Symbol("paused")`)
- **Payload (`EventPaused`):**
  ```rust
  pub struct EventPaused {
      pub admin: Address,
      pub paused_at: u64,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `admin` | `Address` | Address holding the Pauser role that paused submissions. |
  | `paused_at` | `u64` | Ledger timestamp (seconds) when paused. |
- **When it fires:**
  - `pause()`: A Pauser-role holder pauses submissions.

---

#### `proof_reg.unpaused` — Submissions Unpaused

Emitted when protocol administration resumes proof submissions.

- **Topics:** `("proof_reg", "unpaused")`
  - `topics[0]`: `symbol_short!("proof_reg")` (`Symbol("proof_reg")`)
  - `topics[1]`: `symbol_short!("unpaused")` (`Symbol("unpaused")`)
- **Payload (`EventUnpaused`):**
  ```rust
  pub struct EventUnpaused {
      pub admin: Address,
      pub unpaused_at: u64,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `admin` | `Address` | Address holding the Pauser role that resumed submissions. |
  | `unpaused_at` | `u64` | Ledger timestamp (seconds) when unpaused. |
- **When it fires:**
  - `unpause()`: A Pauser-role holder unpauses submissions.

---

#### `proof_reg.adm_prop` — Admin Transfer Proposed

Emitted when the root admin proposes a new admin address (#343). The proposal
sits in instance storage until the proposed address accepts it, a newer
proposal overwrites it, or the root admin cancels it.

- **Topics:** `("proof_reg", "adm_prop")`
  - `topics[0]`: `symbol_short!("proof_reg")` (`Symbol("proof_reg")`)
  - `topics[1]`: `symbol_short!("adm_prop")` (`Symbol("adm_prop")`)
- **Payload:** `Address` — the proposed new root admin.
- **When it fires:**
  - `propose_admin(new_admin)`: Root admin proposes a new admin. Overwrites any existing pending proposal.
- **Monitoring:** an unexpected proposal signals a pending governance change — verify the proposed address is intended before it accepts.

---

#### `proof_reg.adm_acc` — Admin Transfer Accepted

Emitted when the pending admin candidate accepts the transfer (#343). On
acceptance the candidate becomes the new root admin AND inherits every role the
outgoing admin held; the outgoing admin loses all privileged access.

- **Topics:** `("proof_reg", "adm_acc")`
  - `topics[0]`: `symbol_short!("proof_reg")` (`Symbol("proof_reg")`)
  - `topics[1]`: `symbol_short!("adm_acc")` (`Symbol("adm_acc")`)
- **Payload:** `Address` — the address that accepted and is now root admin.
- **When it fires:**
  - `accept_admin()`: Pending candidate accepts the proposed transfer.

---

#### `proof_reg.adm_canc` — Admin Proposal Cancelled

Emitted when the root admin cancels a pending admin proposal (#343). No
transfer takes place and the pending entry is cleared.

- **Topics:** `("proof_reg", "adm_canc")`
  - `topics[0]`: `symbol_short!("proof_reg")` (`Symbol("proof_reg")`)
  - `topics[1]`: `symbol_short!("adm_canc")` (`Symbol("adm_canc")`)
- **Payload:** `()` — empty.
- **When it fires:**
  - `cancel_admin_proposal()`: Root admin cancels the pending proposal.

---

#### Non-Event Operations in ProofRegistry

| Function | Description | Reason No Event Emitted |
|---|---|---|
| `bump_claim` | Storage TTL extension | Maintenance operation renewing persistent entry rent. |
| `migrate_record` | Legacy storage shape migration | Internal migration upgrading legacy storage formats to current `ProofRecord` structure. |

---

### 2. IssuerRegistry (`contract = "iss_reg"`)

#### `iss_reg.register` — Issuer Registered or Updated

Emitted when an issuer is registered or their public key/credential types are updated.

- **Topics:** `("iss_reg", "register")`
  - `topics[0]`: `symbol_short!("iss_reg")` (`Symbol("iss_reg")`)
  - `topics[1]`: `symbol_short!("register")` (`Symbol("register")`)
- **Payload (`EventIssuerRegistered`):**
  ```rust
  pub struct EventIssuerRegistered {
      pub issuer: Address,
      pub pubkey: BytesN<64>,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `issuer` | `Address` | Stellar address of the newly registered or updated issuer. |
  | `pubkey` | `BytesN<64>` | The issuer's secp256k1 public key (`x ‖ y`, 32 bytes each). |
- **When it fires:**
  - `register_issuer(issuer_id, pubkey, credential_types)`: Admin registers or updates an issuer.

---

#### `iss_reg.revoked` — Issuer Revoked

Emitted when an issuer is revoked by administration.

- **Topics:** `("iss_reg", "revoked")`
  - `topics[0]`: `symbol_short!("iss_reg")` (`Symbol("iss_reg")`)
  - `topics[1]`: `symbol_short!("revoked")` (`Symbol("revoked")`)
- **Payload (`EventIssuerRevoked`):**
  ```rust
  pub struct EventIssuerRevoked {
      pub issuer: Address,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `issuer` | `Address` | Address of the revoked issuer. |
- **When it fires:**
  - `revoke_issuer(issuer_id)`: Admin marks an issuer as revoked.

---

#### `iss_reg.key_rot` — Issuer Signing Key Rotated

Emitted when an admin rotates an issuer's signing key. The previous key is
retired with a validity window so credentials it already signed keep verifying;
new issuance uses the new key.

- **Topics:** `("iss_reg", "key_rot")`
  - `topics[0]`: `symbol_short!("iss_reg")` (`Symbol("iss_reg")`)
  - `topics[1]`: `symbol_short!("key_rot")` (`Symbol("key_rot")`)
- **Payload (`EventIssuerKeyRotated`):**
  ```rust
  pub struct EventIssuerKeyRotated {
      pub issuer: Address,
      pub old_pubkey: BytesN<64>,
      pub new_pubkey: BytesN<64>,
      pub old_key_valid_until: u64,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `issuer` | `Address` | Issuer whose key set changed. |
  | `old_pubkey` | `BytesN<64>` | Key that stopped being the current signing key. |
  | `new_pubkey` | `BytesN<64>` | Key that is current from now on. |
  | `old_key_valid_until` | `u64` | Ledger timestamp after which `old_pubkey` stops validating submissions (inclusive). |
- **When it fires:**
  - `rotate_issuer_key(issuer_id, new_pubkey, old_key_valid_until)`: Admin rotates the key, retiring the old one with a validity window.
- **Monitoring:** ticket for review — confirm the window covers the issuer's outstanding credential expiries and that the signing environment was cut over to `new_pubkey`. An unscheduled rotation should be treated as an incident.

---

#### `iss_reg.key_revk` — Issuer Signing Key Revoked

Emitted when an admin emergency-revokes one of an issuer's signing keys. Unlike
a rotation, the key stops validating immediately, regardless of its validity
window.

- **Topics:** `("iss_reg", "key_revk")`
  - `topics[0]`: `symbol_short!("iss_reg")` (`Symbol("iss_reg")`)
  - `topics[1]`: `symbol_short!("key_revk")` (`Symbol("key_revk")`)
- **Payload (`EventIssuerKeyRevoked`):**
  ```rust
  pub struct EventIssuerKeyRevoked {
      pub issuer: Address,
      pub pubkey: BytesN<64>,
      pub was_current: bool,
      pub revoked_at: u64,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `issuer` | `Address` | Issuer whose key set changed. |
  | `pubkey` | `BytesN<64>` | The key that was killed. |
  | `was_current` | `bool` | `true` when it was the current signing key — the issuer cannot issue until an admin rotates to a new key. `false` when it was a retired key still inside its window. |
  | `revoked_at` | `u64` | Ledger timestamp at which the revocation took effect. |
- **When it fires:**
  - `revoke_issuer_key(issuer_id, pubkey)`: Admin emergency-revokes a key, e.g. on suspected compromise.
- **Monitoring:** page immediately — either a compromise or a broken rotation.

---

#### `iss_reg.adm_prop` — Admin Transfer Proposed

Emitted when the root admin proposes a new admin address (#342). The proposal
sits in instance storage until the proposed address accepts it, a newer
proposal overwrites it, or the root admin cancels it.

- **Topics:** `("iss_reg", "adm_prop")`
  - `topics[0]`: `symbol_short!("iss_reg")` (`Symbol("iss_reg")`)
  - `topics[1]`: `symbol_short!("adm_prop")` (`Symbol("adm_prop")`)
- **Payload:** `Address` — the proposed new root admin.
- **When it fires:**
  - `propose_admin(new_admin)`: Root admin proposes a new admin. Overwrites any existing pending proposal.
- **Monitoring:** an unexpected proposal signals a pending governance change — verify the proposed address is intended before it accepts.

---

#### `iss_reg.adm_acc` — Admin Transfer Accepted

Emitted when the pending admin candidate accepts the transfer (#342). On
acceptance the candidate becomes the new root admin AND inherits every role the
outgoing admin held; the outgoing admin loses all privileged access.

- **Topics:** `("iss_reg", "adm_acc")`
  - `topics[0]`: `symbol_short!("iss_reg")` (`Symbol("iss_reg")`)
  - `topics[1]`: `symbol_short!("adm_acc")` (`Symbol("adm_acc")`)
- **Payload:** `Address` — the address that accepted and is now root admin.
- **When it fires:**
  - `accept_admin()`: Pending candidate accepts the proposed transfer.

---

#### `iss_reg.adm_canc` — Admin Proposal Cancelled

Emitted when the root admin cancels a pending admin proposal (#342). No
transfer takes place and the pending entry is cleared.

- **Topics:** `("iss_reg", "adm_canc")`
  - `topics[0]`: `symbol_short!("iss_reg")` (`Symbol("iss_reg")`)
  - `topics[1]`: `symbol_short!("adm_canc")` (`Symbol("adm_canc")`)
- **Payload:** `()` — empty.
- **When it fires:**
  - `cancel_admin_proposal()`: Root admin cancels the pending proposal.

---

#### Non-Event Operations in IssuerRegistry

| Function | Description | Reason No Event Emitted |
|---|---|---|
| `set_issuer_metadata` | Optional name, URL, logo metadata | Stored directly in persistent entry `DataKey::IssuerMetadata(issuer)` for read-only lookups. |
| `refresh_issuer_keys_ttl` | Extends the lifetime of an issuer's record and key history | Lifetime maintenance only; it changes no issuer state that the events above report. |

Key rotation and revocation are covered above; see
[ISSUER_KEY_ROTATION.md](ISSUER_KEY_ROTATION.md) for the operational procedure.

---

### 3. CredentialVerifier (`contract = "cred_ver"`)

#### `cred_ver.vk_set` — Verification Key Registered

Emitted when a verification key (VK) is registered for a circuit.

- **Topics:** `("cred_ver", "vk_set", <credential_type>)`
  - `topics[0]`: `symbol_short!("cred_ver")` (`Symbol("cred_ver")`)
  - `topics[1]`: `symbol_short!("vk_set")` (`Symbol("vk_set")`)
  - `topics[2]`: `<credential_type>` (`Symbol`)
- **Payload (`EventVkSet`):**
  ```rust
  pub struct EventVkSet {
      pub admin: Address,
      pub version: u32,
      pub contract_version: u32,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `admin` | `Address` | Admin address that registered the verification key. |
| `version` | `u32` | Version assigned to the verification key. |
| `contract_version` | `u32` | CredentialVerifier contract version that emitted the event. |
- **When it fires:**
  - `set_vk(credential_type, version, vk)`: Admin registers a validated UltraHonk VK.

---

#### `cred_ver.vk_pruned` — Obsolete Verification Key Pruned

Emitted when deprecated VK bytes are permanently pruned from storage after the mandatory 90-day safety delay.

- **Topics:** `("cred_ver", "vk_pruned", <credential_type>)`
  - `topics[0]`: `symbol_short!("cred_ver")` (`Symbol("cred_ver")`)
  - `topics[1]`: `symbol_short!("vk_pruned")` (`Symbol("vk_pruned")`)
  - `topics[2]`: `<credential_type>` (`Symbol`)
- **Payload (`EventVkPruned`):**
  ```rust
  pub struct EventVkPruned {
      pub admin: Address,
      pub version: u32,
      pub contract_version: u32,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `admin` | `Address` | Admin address executing the pruning. |
  | `version` | `u32` | Version number of the pruned verification key. |
| `contract_version` | `u32` | CredentialVerifier contract version that emitted the event. |
- **When it fires:**
  - `prune_version(credential_type, version)`: Admin prunes deprecated VK bytes.

---

#### `cred_ver.adm_prop` — Admin Transfer Proposed

Emitted when the root admin proposes a new admin address (#342). The proposal
sits in instance storage until the proposed address accepts it, a newer
proposal overwrites it, or the root admin cancels it.

- **Topics:** `("cred_ver", "adm_prop")`
  - `topics[0]`: `symbol_short!("cred_ver")` (`Symbol("cred_ver")`)
  - `topics[1]`: `symbol_short!("adm_prop")` (`Symbol("adm_prop")`)
- **Payload:** `Address` — the proposed new root admin.
- **When it fires:**
  - `propose_admin(new_admin)`: Root admin proposes a new admin. Overwrites any existing pending proposal.
- **Monitoring:** an unexpected proposal signals a pending governance change — verify the proposed address is intended before it accepts.

---

#### `cred_ver.adm_acc` — Admin Transfer Accepted

Emitted when the pending admin candidate accepts the transfer (#342). On
acceptance the candidate becomes the new root admin AND inherits every role the
outgoing admin held; the outgoing admin loses all privileged access.

- **Topics:** `("cred_ver", "adm_acc")`
  - `topics[0]`: `symbol_short!("cred_ver")` (`Symbol("cred_ver")`)
  - `topics[1]`: `symbol_short!("adm_acc")` (`Symbol("adm_acc")`)
- **Payload:** `Address` — the address that accepted and is now root admin.
- **When it fires:**
  - `accept_admin()`: Pending candidate accepts the proposed transfer.

---

#### `cred_ver.adm_canc` — Admin Proposal Cancelled

Emitted when the root admin cancels a pending admin proposal (#342). No
transfer takes place and the pending entry is cleared.

- **Topics:** `("cred_ver", "adm_canc")`
  - `topics[0]`: `symbol_short!("cred_ver")` (`Symbol("cred_ver")`)
  - `topics[1]`: `symbol_short!("adm_canc")` (`Symbol("adm_canc")`)
- **Payload:** `()` — empty.
- **When it fires:**
  - `cancel_admin_proposal()`: Root admin cancels the pending proposal.

---

#### `cred_ver.upgraded` — CredentialVerifier Upgraded

Emitted when the admin replaces the contract WASM. The event is published before the host function updates the bytecode, so a failed upgrade rolls the event back.

- **Topics:** `("cred_ver", "upgraded")`
- **Payload (`EventContractUpgraded`):**
  ```rust
  pub struct EventContractUpgraded {
      pub admin: Address,
      pub upgraded_at: u64,
  }
  ```
  `admin` is the address authorized by `require_admin`.
- **When it fires:**
  - `upgrade`: Authorized contract bytecode replacement succeeds.

---

#### Non-Event Operations in CredentialVerifier

| Function | Description | Reason No Event Emitted |
|---|---|---|
| `deprecate_version` | Marks VK version as deprecated | Updates persistent status flag `DeprecatedVersion` without event emission. |
| `refresh_latest_version_ttl` | Extends TTL of latest pointer and VK blob | Maintenance rent-renewal operation. |
| `verify_proof` | Stateless cryptographic verification | Pure read-only computation returning boolean result. |

---

### 4. GatedPool (`contract = "gate_pool"`)

#### `gate_pool.deposit` — Gated Deposit

Emitted when a caller successfully deposits into the pool after passing the KYC/claim gate.

- **Topics:** `("gate_pool", "deposit")`
  - `topics[0]`: `symbol_short!("gate_pool")` (`Symbol("gate_pool")`)
  - `topics[1]`: `symbol_short!("deposit")` (`Symbol("deposit")`)
- **Payload (`EventDeposit`):**
  ```rust
  pub struct EventDeposit {
      pub caller: Address,
      pub amount: i128,
      pub new_balance: i128,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `caller` | `Address` | Address depositing funds into the pool. |
  | `amount` | `i128` | Amount deposited. |
  | `new_balance` | `i128` | Caller's resulting balance after deposit. |
- **When it fires:**
  - `deposit(caller, amount)`: Verified caller deposits into pool.

---

#### `gate_pool.withdraw` — Balance Withdrawal

Emitted when a caller withdraws from their balance.

- **Topics:** `("gate_pool", "withdraw")`
  - `topics[0]`: `symbol_short!("gate_pool")` (`Symbol("gate_pool")`)
  - `topics[1]`: `symbol_short!("withdraw")` (`Symbol("withdraw")`)
- **Payload (`EventWithdraw`):**
  ```rust
  pub struct EventWithdraw {
      pub caller: Address,
      pub amount: i128,
      pub new_balance: i128,
  }
  ```
  | Field | Type | Description |
  |---|---|---|
  | `caller` | `Address` | Address withdrawing funds. |
  | `amount` | `i128` | Amount withdrawn. |
  | `new_balance` | `i128` | Caller's resulting balance after withdrawal. |
- **When it fires:**
  - `withdraw(caller, amount)`: Balance owner withdraws from pool.

---

## Credential Types Reference

| Symbol | Rust Construction | Public Input Threshold Field | Description |
|---|---|---|---|
| `kyc` | `symbol_short!("kyc")` | None | Identity verification by an accredited KYC provider. |
| `age` | `symbol_short!("age")` | `threshold_years` (Field 66) | Proof that holder's age meets or exceeds a threshold. |
| `income` | `symbol_short!("income")` | `threshold` (Field 65) | Annual income threshold verification. |
| `funds` | `symbol_short!("funds")` | `threshold` (Field 65) | Liquid balance threshold verification. |
| `jurisdiction` | `Symbol::new(env, "jurisdiction")` | None | Country / regional jurisdiction allowlist compliance. |
| `accreditation` | `Symbol::new(env, "accreditation")` | `threshold` (Field 65) | Accredited investor status verification. |
| `employment` | `Symbol::new(env, "employment")` | `threshold` (Field 65) | Employer / employment credential verification. |

---

## Indexer Subscription & Filtering Guide

Off-chain indexers (e.g. `services/indexer`) monitor events using Soroban RPC `getEvents` or Horizon `/contracts/{id}/events`.

### RPC Filter Patterns

```javascript
// 1. All proof submissions across all credential types:
{
  filters: [{
    type: "contract",
    contractIds: [PROOF_REGISTRY_ID],
    topics: [["AAAAEQAAAAAJcHJvb2ZfcmVn", "AAAAEQAAAAAJc3VibWl0dGVk"]] // ["proof_reg", "submitted"]
  }]
}

// 2. KYC proof submissions specifically:
{
  filters: [{
    type: "contract",
    contractIds: [PROOF_REGISTRY_ID],
    topics: [["AAAAEQAAAAAJcHJvb2ZfcmVn", "AAAAEQAAAAAJc3VibWl0dGVk", "AAAAEQAAAANreWM="]] // ["proof_reg", "submitted", "kyc"]
  }]
}

// 3. All issuer registrations:
{
  filters: [{
    type: "contract",
    contractIds: [ISSUER_REGISTRY_ID],
    topics: [["AAAAEQAAAAdpc3NfcmVn", "AAAAEQAAAAhyZWdpc3Rlcg=="]] // ["iss_reg", "register"]
  }]
}

// 4. Gated pool deposits:
{
  filters: [{
    type: "contract",
    contractIds: [GATED_POOL_ID],
    topics: [["AAAAEQAAAApnYXRlX3Bvb2w=", "AAAAEQAAAAdkZXBvc2l0"]] // ["gate_pool", "deposit"]
  }]
}
```

### Type Deserialization Mapping

| Soroban SDK Rust Type | Soroban ScVal XDR | JavaScript / SDK Type |
|---|---|---|
| `Address` | `ScVal::Address` | `string` (Stellar StrKey `G...` or `C...`) |
| `Symbol` | `ScVal::Symbol` | `string` |
| `u64` | `ScVal::U64` | `number` / `bigint` (Unix timestamp in seconds) |
| `u32` | `ScVal::U32` | `number` |
| `i128` | `ScVal::I128` | `bigint` / `string` |
| `BytesN<64>` | `ScVal::Bytes` | `Buffer` / `Uint8Array` (64 bytes hex) |

### SDK Real-Time Subscription Helper (`#392`)

Protocols that need push-style notification when a watched wallet gains or
loses a claim should use `subscribeClaims()` from `@stellarcred/sdk` instead
of decoding these events themselves. It consumes the indexer service
(`services/indexer`) so a single subscription covers many wallets:

- **Gains** stream from `GET /recent` — rows are the indexed
  `("proof_reg", "submitted", <credential_type>)` events, ordered by
  `(ledger_sequence, id)`; the helper walks pages newer than its stored
  keyset cursor once per `pollMs`.
- **Losses** (`("proof_reg", "revoked", <credential_type>)`) are detected by
  diffing periodic `GET /claims?wallet=…` snapshots (the `revoked` flag), and
  proof expiry is computed locally from the indexed `expiry` timestamps.

Because both endpoints derive from the event payloads above, event schema
stability (see §Schema Stability Guarantees) is what makes the subscription
feed safe to build on. See the SDK README §`subscribeClaims` for the callback
and webhook payload schemas. For the ordering keys, boundaries, duplicate
handling, and stale/invalid cursor rules those cursors must follow, see
[INDEXER_CURSOR_CONTRACT.md](INDEXER_CURSOR_CONTRACT.md).

---

## Schema Stability Guarantees & Drift Prevention

1. **Immutable Topic Schemas**: Topic position and symbol values are guaranteed stable across contract upgrades.
2. **Deterministic Payload Schema**: Field names and types in `#[contracttype]` structs are preserved. Serialized structs are XDR maps; consumers must address fields by name rather than rely on map iteration order.
3. **Continuous Drift Protection**: `contracts/test_support/tests/event_conformance.rs` parses the catalog and Rust payload structs in this file at test runtime, executes representative calls against all four contracts, and compares the emitted topic tuples and decoded payload field names/types with this specification. CI runs it with `cargo test -p test_support --locked`. Missing catalog entries, undocumented emitted events, changed topic arity, renamed payload fields, and type changes fail with expected/actual diagnostics. Keep this file as the single event schema; do not duplicate it in tests.

---

### IssuerRegistry — Two-step credential trust update events (#901)

Emitted by the `propose_trust_update` / `approve_trust_update` / `reject_trust_update` / `cancel_trust_update` functions. The underlying operation (register / revoke / rotate / set_metadata) still emits its own canonical event on approval — these lifecycle events exist so indexers can reconstruct the *proposal* audit trail even when the operation is rejected or cancelled.

| Contract | Event | Topics Tuple | Payload Struct | Emitting Method(s) | Authorization |
|---|---|---|---|---|---|
| `IssuerRegistry` | `trust_prop` | `("iss_reg", "trust_prop")` | `(proposer: Address, action: TrustAction, proposed_at: u64)` | `propose_trust_update` | Admin |
| `IssuerRegistry` | `trust_appr` | `("iss_reg", "trust_appr")` | `(approver: Address, action: TrustAction, approved_at: u64)` | `approve_trust_update` | Admin (≠ proposer) |
| `IssuerRegistry` | `trust_rej` | `("iss_reg", "trust_rej")` | `String` | `reject_trust_update` | Admin |
| `IssuerRegistry` | `trust_canc` | `("iss_reg", "trust_canc")` | `()` | `cancel_trust_update` | Admin |

**Self-approval is forbidden** — `approve_trust_update` panics with `Error::SelfApprovalForbidden` (15) if called by the proposer. **Break-glass remains out-of-band** — `revoke_issuer_key` emits only its existing `key_revk` event and does not interact with the proposal queue.

#### `proof_reg.fee_cfg` — Fee Config Updated

- **Payload (`EventFeeConfigUpdated`):**
  ```rust
  pub struct EventFeeConfigUpdated {
      pub admin: Address,
      pub base_fee: i128,
      pub epoch_duration_secs: u64,
      pub tier_count: u32,
  }
  ```

#### `proof_reg.fee_rec` — Partner Verification Recorded

- **Payload (`EventPartnerVerificationRecorded`):**
  ```rust
  pub struct EventPartnerVerificationRecorded {
      pub partner: Address,
      pub epoch: u64,
      pub volume: u64,
      pub net_fee: i128,
      pub rebate_amount: i128,
      pub discount_bps: u32,
  }
  ```

#### `proof_reg.rebate` — Rebate Claimed

- **Payload (`EventRebateClaimed`):**
  ```rust
  pub struct EventRebateClaimed {
      pub partner: Address,
      pub epoch: u64,
      pub amount: i128,
  }
  ```

#### `cred_ver.tl_cfg` — VK Timelock Configured

- **Payload (`EventVkTimelockConfigured`):**
  ```rust
  pub struct EventVkTimelockConfigured {
      pub admin: Address,
      pub threshold: u32,
      pub delay_seconds: u64,
  }
  ```

#### `cred_ver.vk_prop` — VK Update Proposed

- **Payload (`EventVkProposed`):**
  ```rust
  pub struct EventVkProposed {
      pub proposer: Address,
      pub version: u32,
      pub proposed_at: u64,
  }
  ```

#### `cred_ver.vk_appr` — VK Update Approved

- **Payload (`EventVkApproved`):**
  ```rust
  pub struct EventVkApproved {
      pub approver: Address,
      pub version: u32,
      pub approvals_count: u32,
      pub threshold: u32,
  }
  ```

#### `cred_ver.vk_canc` — VK Proposal Cancelled

- **Payload (`EventVkCancelled`):**
  ```rust
  pub struct EventVkCancelled {
      pub caller: Address,
      pub version: u32,
  }
  ```

#### `cred_ver.rot_prop` — Verifier Rotation Proposed

- **Payload (`EventVerifierRotationProposed`):**
  ```rust
  pub struct EventVerifierRotationProposed {
      pub proposer: Address,
      pub proposed_admin: Address,
      pub proposed_at: u64,
  }
  ```

#### `cred_ver.rot_appr` — Verifier Rotation Approved

- **Payload (`EventVerifierRotationApproved`):**
  ```rust
  pub struct EventVerifierRotationApproved {
      pub approver: Address,
      pub approved_at: u64,
  }
  ```

#### `cred_ver.rot_enac` — Verifier Rotation Enacted

- **Payload (`EventVerifierRotationEnacted`):**
  ```rust
  pub struct EventVerifierRotationEnacted {
      pub previous_admin: Address,
      pub new_admin: Address,
      pub enacted_at: u64,
  }
  ```

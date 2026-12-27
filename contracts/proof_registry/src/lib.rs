#![no_std]
// The `submit_proof` function requires `env` + 7 domain parameters; grouping
// them into a request struct would change the on-chain ABI that callers depend
// on. The lint fires through macro expansion (contractimpl / contractclient),
// where item-level #[allow] attributes are not propagated, so we suppress it
// at the crate level here.
#![allow(clippy::too_many_arguments)]
//! ProofRegistry
//!
//! v1 public-surface freeze: the canonical compatibility page listing each frozen
//! surface (contract ABI, events, errors, circuit layouts, version promises) and its
//! source of truth lives at `docs/v1-public-surface.md`. Changes touching any frozen
//! surface require sign-off from the contract, circuits, and SDK maintainers per the
//! release-scope review checklist in that document.
//!
//! Caches successful verifications so protocols don't re-run the (expensive)
//! UltraHonk verifier on every interaction. A holder proves once; the registry
//! records "this address satisfies credential X until ledger time T". Any gated
//! protocol then makes a single cheap `is_verified` call.
//!
//! On `submit_proof` the registry (1) checks the named issuer is registered and
//! trusted for the credential type via IssuerRegistry, (2) forwards the proof to
//! CredentialVerifier, and only caches the result if both pass.
//!
//! `submit_proofs_batch` accepts up to 5 `ProofSubmission` entries and verifies
//! and stores all of them atomically: if any single proof fails the entire call
//! reverts, saving the holder from multiple wallet confirmations and fee payments.
//!
//! `submit_aggregate_proof` verifies a single aggregate proof covering N
//! credential types (N=2 PoC: KYC + age) and stores all claims atomically.
//!
//! Privileged actions are governed by role-based access control (RBAC): the
//! constructor seeds the `admin`, `upgrader` and `pauser` roles with the
//! deployer address, and each privileged function is guarded by the role it
//! maps to (`upgrade` → `upgrader`, `pause`/`unpause` → `pauser`,
//! `migrate_record` → `admin`). Roles are stored as a
//! `Map<Symbol, Address>` (role name → current holder); the root admin can
//! delegate or rotate holders via `grant_role` / `revoke_role`, and anyone can
//! query membership with `has_role`.
//!
//! Admin transfer is two-step (#343): the root admin calls `propose_admin`
//! with the incoming address, and that address must call `accept_admin` to
//! take over. On acceptance, the accepted address becomes the new root admin
//! AND inherits every role the outgoing admin held — a wholesale governance
//! transfer, matching what the old single-step `set_admin` did. A pending
//! proposal can be overwritten by another `propose_admin` or cleared with
//! `cancel_admin_proposal`.

use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, panic_with_error,
    symbol_short, Address, Bytes, BytesN, Env, Map, Symbol, Val, Vec,
};

pub mod storage_keys;
pub use storage_keys::{
    derive_namespaced_key, BillingKey, DomainKey, NamespacedKey, RevocationKey, SchemaKey,
    StorageDomain, VerifierKey,
};

// ── Contract versioning ──────────────────────────────────────────────────────
// Semantic version: MAJOR.MINOR.PATCH
// Increment MAJOR on breaking changes (new entry points, changed ABI)
// Increment MINOR on additive changes (new events, new query endpoints)
// Increment PATCH on bug fixes with no ABI changes
const CONTRACT_VERSION: u32 = 1_001_000; // 1.1.0 encoded as (major * 1000000) + (minor * 1000) + patch

// ── Data schema versioning ──────────────────────────────────────────────────────
// ProofRecord schema versions: used for forward-compatible migrations.
// Increment when ProofRecord structure changes (fields added, removed, or reordered).
// Current schema: includes vk_version, issuer, threshold, revoked, verified_at, expiry.
const PROOF_RECORD_SCHEMA_VERSION: u32 = 1;

// ── Event topic constants ────────────────────────────────────────────────────

// NOTE: `#[contractevent]` (the newer Soroban SDK macro for typed events) is
// deliberately not used here. `#[contractevent]` derives fixed topic values
// from the type/field names and doesn't support runtime-composed topic tuples
// like `(symbol_short!("proof_reg"), symbol_short!("submitted"), credential_type)`.
// We publish through `env.events().publish` directly instead, which triggers
// the SDK's deprecation warning — hence `#[allow(deprecated)]` on every method
// that emits an event. Revisit if the SDK adds dynamic-topic support to
// `#[contractevent]`.

/// Payload emitted when a proof is successfully verified and stored.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventProofSubmitted {
    pub holder: Address,
    pub issuer: Address,
    pub verified_at: u64,
    pub expiry: u64,
}

/// Reason codes for issuer-initiated proof revocations (#393).
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RevocationReason {
    /// Credential has passed its validity period.
    Expired = 0,
    /// A newer credential has replaced this one.
    Superseded = 1,
    /// Credential was issued based on fraudulent information.
    Fraud = 2,
    /// The holder requested their own revocation.
    UserRequest = 3,
    /// Revocation for an unspecified or other reason.
    Other = 4,
}

/// Payload emitted when an issuer revokes a holder's proof.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventProofRevoked {
    pub holder: Address,
    pub issuer: Address,
    pub revoked_at: u64,
    pub reason: RevocationReason,
}

/// Individual entry in the on-chain revocation registry.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RevocationEntry {
    pub holder: Address,
    pub credential_type: Symbol,
    pub issuer: Address,
    pub revoked_at: u64,
    pub reason: RevocationReason,
}

/// Paginated result returned to clients.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RevocationPage {
    pub items: Vec<RevocationEntry>,
    pub start: u32,
    pub limit: u32,
    pub total: u32,
    pub next_cursor: Option<u32>,
    pub has_more: bool,
}

/// Payload emitted when a paginated revocation query is executed.
/// Topics: ("proof_reg", "rev_page")
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventRevocationPageQueried {
    pub start: u32,
    pub limit: u32,
    pub count: u32,
    pub total: u32,
    pub next_cursor: Option<u32>,
}

/// Payload emitted when a holder revokes their own cached proof.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventHolderRevoked {
    pub holder: Address,
    pub revoked_at: u64,
    pub reason: RevocationReason,
}

/// Payload emitted when submissions are paused.
/// Topics: ("proof_reg", "paused")
///
/// The `admin` field carries the address that performed the pause — under RBAC
/// this is the holder of the `pauser` role, which may differ from the root
/// admin. The field name is kept as `admin` to preserve the event ABI that
/// existing indexers parse.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventPaused {
    pub admin: Address,
    pub paused_at: u64,
}

/// Payload emitted when submissions are unpaused.
/// Topics: ("proof_reg", "unpaused")
///
/// The `admin` field carries the address that performed the unpause — under
/// RBAC this is the holder of the `pauser` role (see [`EventPaused`]).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventUnpaused {
    pub admin: Address,
    pub unpaused_at: u64,
}

/// Payload emitted when the contract is upgraded (new WASM deployed).
/// Topics: ("proof_reg", "upgraded")
#[contracttype]
#[derive(Clone)]
pub struct EventContractUpgraded {
    pub admin: Address,
    pub new_wasm_hash: BytesN<32>,
    pub upgraded_at: u64,
    /// Previous contract version (encoded as major * 1000000 + minor * 1000 + patch)
    pub from_version: u32,
    /// New contract version (encoded as major * 1000000 + minor * 1000 + patch)
    pub to_version: u32,
}

/// Payload emitted when a holder grants a verifier delegated read access
/// (#396). `credential_type` is already in the event topic tuple, matching
/// `EventProofSubmitted`'s convention, so it isn't repeated here.
#[contracttype]
#[derive(Clone)]
pub struct EventVerificationGranted {
    pub holder: Address,
    pub verifier: Address,
    pub expiry: u64,
}

/// Payload emitted when a holder revokes a previously-granted delegation.
#[contracttype]
#[derive(Clone)]
pub struct EventVerificationRevoked {
    pub holder: Address,
    pub verifier: Address,
}

/// Payload emitted when a nullifier is seen and recorded for an application context (#395).
/// Topics: ("proof_reg", "nullifier")
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventNullifierUsed {
    pub app_context: BytesN<32>,
    pub nullifier: BytesN<32>,
    pub recorded_at: u64,
}

/// Payload emitted when a presentation nonce passes entropy checks and is consumed (#1087).
/// Topics: ("proof_reg", "nonce")
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventPresentationNonceUsed {
    pub session_context: BytesN<32>,
    pub nonce_hash: BytesN<32>,
    pub recorded_at: u64,
}

/// Minimum presentation nonce byte length (32 bytes = 256 bits, #1087).
const MIN_NONCE_BYTES: u32 = 32;
/// Minimum distinct byte values required in the leading 32 bytes of a presentation nonce (#1087).
const MIN_NONCE_DISTINCT_BYTES: u32 = 16;
/// Allowed 1-bit popcount bounds across the leading 256 bits (~8 sigma around 128, #1087).
const MIN_NONCE_POPCOUNT: u32 = 64;
const MAX_NONCE_POPCOUNT: u32 = 192;

// Persistent-entry lifetime management
const DAY_IN_LEDGERS: u32 = 17280;
const SECONDS_PER_LEDGER: u64 = 5;
const PROOF_BUMP_THRESHOLD: u32 = DAY_IN_LEDGERS;
const PROOF_TTL: u32 = 90 * DAY_IN_LEDGERS;
const MAX_CREDENTIAL_TTL_SECS: u64 = 365 * 86_400; // 1 year, in seconds

/// Maximum number of submissions accepted by `submit_proofs_batch`.
const MAX_BATCH_SIZE: u32 = 5;

/// Maximum number of revocations returned in a single page.
pub const MAX_REVOCATION_PAGE_SIZE: u32 = 20;

// ── Aggregate proof public-input layout (N=2: KYC + age) ────────────────────
// The aggregate_proof circuit packs N credential public inputs sequentially,
// followed by num_credentials as the last field.
//
// KYC (65 fields): commitment(1) + issuer_x(32) + issuer_y(32)
// Age  (67 fields): commitment(1) + issuer_x(32) + issuer_y(32) +
//                    current_date(1) + threshold_years(1)
//
// Field indices (0-based) within public_inputs.
// These constants document the fixed layout for auditors; runtime logic uses
// `field_offset + aggregate_field_count` instead of referencing them directly.
#[allow(dead_code)]
const AGG_FIELD_KYC_START: u32 = 0;
#[allow(dead_code)]
const AGG_FIELD_KYC_PUBKEY: u32 = 1;
#[allow(dead_code)]
const AGG_FIELD_AGE_START: u32 = 65;
#[allow(dead_code)]
const AGG_FIELD_AGE_PUBKEY: u32 = 66;
#[allow(dead_code)] // AGG_FIELD_AGE_START(65) + 1 + 32 + 32 + 1 = 131
const AGG_FIELD_AGE_THRESHOLD: u32 = 131;
const AGG_FIELD_NUM_CREDENTIALS: u32 = 132;

/// Typed client for the deployed CredentialVerifier contract.
#[contractclient(name = "VerifierClient")]
pub trait VerifierInterface {
    fn verify_proof(
        env: Env,
        credential_type: Symbol,
        proof: Bytes,
        public_inputs: Bytes,
        vk_version: Option<u32>,
    ) -> bool;
}

/// Typed client for the deployed IssuerRegistry contract.
#[contractclient(name = "IssuerClient")]
pub trait IssuerRegistryInterface {
    fn is_valid_issuer(env: Env, issuer_id: Address, credential_type: Symbol) -> bool;
    fn get_issuer_pubkey(env: Env, issuer_id: Address) -> BytesN<64>;
    /// Accepts the issuer's current key and any retired key that is still
    /// inside its validity window and has not been emergency-revoked, so
    /// credentials issued before a rotation keep verifying.
    fn is_valid_issuer_key(env: Env, issuer_id: Address, pubkey: BytesN<64>) -> bool;
}

const PUBKEY_START_FIELD: u32 = 1;
const FIELD_BYTES: u32 = 32;

/// On-chain record storing the result of a successful proof verification.
#[contracttype]
#[derive(Clone, Debug)]
pub struct ProofRecord {
    pub verified_at: u64,
    pub expiry: u64,
    pub threshold: Option<u64>,
    pub revoked: bool,
    pub issuer: Option<Address>,
    pub vk_version: u32,
    pub reason: RevocationReason,
}

/// Legacy 4-field proof record layout used before the `issuer` and `vk_version`
/// fields were added. Used only during data migration via [`ProofRegistry::migrate_record`].
#[contracttype]
#[derive(Clone)]
pub struct LegacyProofRecord {
    pub verified_at: u64,
    pub expiry: u64,
    pub threshold: Option<u64>,
    pub revoked: bool,
}

/// A single proof entry in a batch submission to [`ProofRegistry::submit_proofs`].
#[contracttype]
#[derive(Clone)]
pub struct ProofSubmission {
    pub credential_type: Symbol,
    pub proof: Bytes,
    pub public_inputs: Vec<u32>,
    pub issuer_id: Address,
    pub expiry: u64,
    pub vk_version: Option<u32>,
}

/// Resource consumption bounds estimated for recursive / aggregate proof verification.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProofResourceEstimate {
    pub cpu_instructions: u64,
    pub memory_bytes: u64,
    pub read_bytes: u64,
}

/// Payload emitted when protocol fee tiering configuration is updated (#1021).
/// Topics: ("proof_reg", "fee_cfg")
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventFeeConfigUpdated {
    pub admin: Address,
    pub base_fee: i128,
    pub epoch_duration_secs: u64,
    pub tier_count: u32,
}

/// Payload emitted when a partner verification batch is metered against fee tiers (#1021).
/// Topics: ("proof_reg", "fee_rec", partner)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventPartnerVerificationRecorded {
    pub partner: Address,
    pub epoch: u64,
    pub volume: u64,
    pub net_fee: i128,
    pub rebate_amount: i128,
    pub discount_bps: u32,
}

/// Payload emitted when a partner claims accrued verification rebates (#1021).
/// Topics: ("proof_reg", "rebate", partner)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventRebateClaimed {
    pub partner: Address,
    pub epoch: u64,
    pub amount: i128,
}

/// Maximum number of configurable partner fee tiers (#1021).
const MAX_FEE_TIERS: u32 = 16;
/// Basis-point denominator (10_000 bps = 100%).
const MAX_DISCOUNT_BPS: u32 = 10_000;

/// Volume threshold and discount rate for a single partner fee tier (#1021).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeTier {
    /// Minimum cumulative verifications within an epoch to qualify for this tier.
    pub min_volume: u64,
    /// Discount/rebate percentage in basis points (0..=10_000).
    pub discount_bps: u32,
}

/// Protocol-wide fee schedule and epoch window configuration (#1021).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeConfig {
    /// Base fee per verification in stroops.
    pub base_fee: i128,
    /// Length of each volume-tracking epoch window in seconds.
    pub epoch_duration_secs: u64,
    /// Fee tiers sorted strictly ascending by `min_volume`.
    pub tiers: Vec<FeeTier>,
}

/// Cumulative verification volume and fee accounting for a partner in an epoch (#1021).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PartnerVolume {
    /// The epoch this record belongs to.
    pub epoch: u64,
    /// Total number of verifications performed this epoch.
    pub verification_count: u64,
    /// Total net fees charged to the partner this epoch.
    pub total_fees_charged: i128,
    /// Total rebates accrued by the partner this epoch.
    pub total_rebates_accrued: i128,
}

/// Computed fee and rebate breakdown for a partner verification request (#1021).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeQuote {
    /// Total base fee before any tier discount.
    pub base_fee: i128,
    /// Discount applied in basis points.
    pub discount_bps: u32,
    /// Rebate amount credited back to the partner.
    pub rebate_amount: i128,
    /// Net fee after rebate deduction.
    pub net_fee: i128,
    /// Index of the matching fee tier (0-based).
    pub tier_index: u32,
    /// Current epoch at time of computation.
    pub epoch: u64,
    /// Projected cumulative volume after this request.
    pub epoch_volume: u64,
}

/// Storage key discriminants for all contract-managed state.
///
/// Instance-storage keys (`Admin`, `PendingAdmin`, `Roles`, `Verifier`,
/// `IssuerRegistry`, `Paused`, `ProofRecordSchemaVersion`,
/// `LastMigrationTimestamp`) live in the contract instance.
/// Persistent-storage keys (`Proof`, `Delegation`, `Nullifier`,
/// `PresentationNonce`) are keyed per holder/session and use TTL bump logic.
/// Domain-separated hierarchical keys (`Domain`) use the `DomainKey` hierarchy
/// from `storage_keys` for billing and nested registry state.
#[contracttype]
pub enum DataKey {
    /// Current root admin address.
    Admin,
    /// Pending root-admin candidate set by `propose_admin` and consumed by
    /// `accept_admin` (#343).
    PendingAdmin,
    /// RBAC: role name (Symbol) → current holder (Address).
    Roles,
    /// Address of the deployed CredentialVerifier contract.
    Verifier,
    /// Address of the deployed IssuerRegistry contract.
    IssuerRegistry,
    /// Boolean flag: `true` when new submissions are paused.
    Paused,
    /// Cached verification record for `(holder, credential_type)`.
    Proof(Address, Symbol),
    /// Tracks the schema version of stored ProofRecords.
    /// Used for forward-compatible migrations when ProofRecord shape changes.
    ProofRecordSchemaVersion,
    /// Timestamp of the last data migration (for audit trail).
    LastMigrationTimestamp,
    /// (holder, verifier, credential_type) -> expiry (unix seconds). A
    /// scoped, time-boxed grant letting `verifier` read `holder`'s
    /// `credential_type` result via `check_delegated_verification` (#396).
    Delegation(Address, Address, Symbol),
    /// (app_context, nullifier) -> bool. Stores whether a nullifier has been
    /// consumed within an application context to enforce Sybil resistance (#395).
    Nullifier(BytesN<32>, BytesN<32>),
    /// (session_context, sha256(nonce)) -> bool. Tracks consumed presentation
    /// nonces to guarantee replay rejection across verification sessions (#1087).
    PresentationNonce(BytesN<32>, BytesN<32>),
    /// Domain-separated hierarchical storage key for nested registries and
    /// billing/fee-tier state (#1022, #1021).
    Domain(DomainKey),
    /// Total number of unique revocations recorded (#1010).
    RevocationCount,
    /// Revocation record by sequential 0-based index (#1010).
    RevocationEntry(u32),
    /// Index mapping for idempotent revocation updates:
    /// (holder, credential_type) -> index (#1010).
    RevocationIndex(Address, Symbol),
}

impl DataKey {
    /// Returns the logical [`StorageDomain`] owning this storage key (#1022).
    pub fn storage_domain(&self) -> StorageDomain {
        match self {
            DataKey::Admin | DataKey::PendingAdmin | DataKey::Roles | DataKey::Paused => {
                StorageDomain::Governance
            }
            DataKey::Verifier | DataKey::IssuerRegistry => StorageDomain::Verifier,
            DataKey::Proof(_, _) => StorageDomain::Proof,
            DataKey::ProofRecordSchemaVersion | DataKey::LastMigrationTimestamp => {
                StorageDomain::Schema
            }
            DataKey::Delegation(_, _, _) => StorageDomain::Delegation,
            DataKey::Nullifier(_, _) => StorageDomain::Nullifier,
            DataKey::PresentationNonce(_, _) => StorageDomain::Nullifier,
            DataKey::RevocationCount
            | DataKey::RevocationEntry(_)
            | DataKey::RevocationIndex(_, _) => StorageDomain::Revocation,
            DataKey::Domain(dk) => dk.domain(),
        }
    }

    /// Returns the explicit 4-byte domain prefix tag for this storage key (#1022).
    pub fn domain_prefix(&self) -> [u8; 4] {
        self.storage_domain().prefix_bytes()
    }
}

/// Error codes returned by ProofRegistry entry points.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// Contract has not been initialized (`__constructor` not yet called).
    NotInitialized = 1,
    /// The cryptographic proof failed verification by CredentialVerifier.
    VerificationFailed = 2,
    /// The caller is not authorized to perform this action.
    NotAuthorized = 3,
    /// The named issuer is not registered or not trusted for this credential type.
    IssuerNotTrusted = 4,
    /// The public key embedded in `public_inputs` does not match the issuer's registered key.
    IssuerKeyMismatch = 5,
    /// No proof record exists for the given `(holder, credential_type)` pair.
    ProofNotFound = 6,
    /// `submit_proofs_batch` received more than [`MAX_BATCH_SIZE`] entries.
    BatchTooLarge = 7,
    /// `submit_proofs_batch` received an empty submissions vector.
    BatchEmpty = 8,
    /// The same credential type appears more than once in a batch submission.
    DuplicateCredentialType = 9,
    /// The aggregate proof public-input layout does not match the expected circuit layout.
    AggregateLayoutInvalid = 10,
    /// Proof submissions are paused; call `unpause` to resume.
    SubmissionsPaused = 11,
    /// `expiry` is not in the future, or is too far in the future.
    InvalidExpiry = 12,
    /// The caller is not the holder of the role required by this function.
    RoleNotHeld = 13,
    /// `revoke_role` named an address that is not the current holder of the role.
    RoleHolderMismatch = 14,
    /// `accept_admin` was called with no pending proposal (#343).
    NoPendingAdmin = 15,
    /// The nullifier has already been consumed in this application context (#395).
    NullifierAlreadyUsed = 16,
    /// The presentation nonce failed minimum 256-bit cryptographic entropy checks (#1087).
    WeakNonceEntropy = 17,
    /// The presentation nonce has already been consumed for this verification session (#1087).
    NonceAlreadyUsed = 18,
    /// Fee tier configuration or verification volume parameter is invalid (#1021).
    InvalidFeeConfig = 19,
}

#[contract]
pub struct ProofRegistry;

fn vec_u32_to_bytes(env: &Env, vec: &Vec<u32>) -> Bytes {
    let mut bytes = Bytes::new(env);
    for val in vec.iter() {
        bytes.append(&Bytes::from_array(env, &val.to_be_bytes()));
    }
    bytes
}

/// Verify that a presentation nonce provides at least 256 bits of
/// cryptographic entropy and rejects weak or predictable patterns (#1087).
fn has_minimum_nonce_entropy(nonce: &Bytes) -> bool {
    if nonce.len() < MIN_NONCE_BYTES {
        return false;
    }

    let mut sample = [0u8; 32];
    nonce.slice(0..32).copy_into_slice(&mut sample);

    let mut seen = [false; 256];
    let mut distinct: u32 = 0;
    let mut popcount: u32 = 0;

    for &b in &sample {
        if !seen[usize::from(b)] {
            seen[usize::from(b)] = true;
            distinct += 1;
        }
        popcount += b.count_ones();
    }

    if distinct < MIN_NONCE_DISTINCT_BYTES {
        return false;
    }
    if !(MIN_NONCE_POPCOUNT..=MAX_NONCE_POPCOUNT).contains(&popcount) {
        return false;
    }

    // Reject constant-stride arithmetic sequences (e.g. 0,1,2..31 or 31,30..0).
    let first_delta = sample[1].wrapping_sub(sample[0]);
    let constant_stride = sample
        .windows(2)
        .all(|w| w[1].wrapping_sub(w[0]) == first_delta);
    !constant_stride
}

#[contractimpl]
impl ProofRegistry {
    /// Initialize the contract, seeding the `admin`, `upgrader`, and `pauser`
    /// roles with the deployer's address and recording the verifier and issuer
    /// registry contract addresses.
    pub fn __constructor(env: Env, admin: Address, verifier: Address, issuer_registry: Address) {
        // Reject a second initialization (#1363). The contract is deployed via
        // `__constructor`, so re-running it (e.g. re-deploying at the same
        // address) must not be able to overwrite the deployed admin, verifier
        // and issuer registry. `Admin` is written first, so its presence is the
        // "already initialized" marker.
        if env.storage().instance().has(&DataKey::Admin) {
            panic_with_error!(&env, Error::NotInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Verifier, &verifier);
        env.storage()
            .instance()
            .set(&DataKey::IssuerRegistry, &issuer_registry);
        env.storage().instance().set(&DataKey::Paused, &false);
        // Seed the admin, upgrader and pauser roles with the deployer so the
        // contract works out of the box; each role can be delegated to a
        // different key via `grant_role` so upgrade power and pause power are
        // scoped and rotatable independently of day-to-day administration.
        let mut roles: Map<Symbol, Address> = Map::new(&env);
        roles.set(symbol_short!("admin"), admin.clone());
        roles.set(symbol_short!("upgrader"), admin.clone());
        roles.set(symbol_short!("pauser"), admin);
        env.storage().instance().set(&DataKey::Roles, &roles);
    }

    /// Returns the contract version as an encoded u32.
    /// Encoding: (major * 1000000) + (minor * 1000) + patch
    /// Example: 1.2.3 -> 1002003
    pub fn version(env: Env) -> u32 {
        let _ = env; // Silence unused warning
        CONTRACT_VERSION
    }

    /// Replace the contract wasm. Upgrader-role only — the holder of the
    /// `upgrader` role may be a different key than the root admin, so upgrade
    /// power can be delegated or rotated independently of other governance.
    #[allow(deprecated)]
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        Self::require_role(&env, &symbol_short!("upgrader"));

        let from_version = CONTRACT_VERSION;
        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("upgraded")),
            EventContractUpgraded {
                admin: Self::roles(&env).get(symbol_short!("upgrader")).unwrap(),
                new_wasm_hash: new_wasm_hash.clone(),
                upgraded_at: env.ledger().timestamp(),
                from_version,
                to_version: from_version,
            },
        );

        env.storage()
            .instance()
            .set(&DataKey::LastMigrationTimestamp, &env.ledger().timestamp());

        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    /// Propose a new root admin. Root-admin only. Overwrites any existing
    /// pending proposal. Emits `("proof_reg", "adm_prop")` with the proposed
    /// address as the payload (#343).
    #[allow(deprecated)]
    pub fn propose_admin(env: Env, new_admin: Address) {
        Self::require_admin(&env);
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);

        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("adm_prop")),
            new_admin,
        );
    }

    /// Accept the pending root-admin role. Callable only by the address named
    /// in the most recent `propose_admin`. On success the accepted address
    /// becomes the new `DataKey::Admin` AND inherits every role the outgoing
    /// admin held — matching the wholesale governance transfer the old
    /// single-step `set_admin` performed. Emits `("proof_reg", "adm_acc")`
    /// with the new admin as the payload (#343).
    #[allow(deprecated)]
    pub fn accept_admin(env: Env) {
        let pending: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoPendingAdmin));
        pending.require_auth();

        let old_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized));

        // Wholesale governance transfer: hand the new admin every role the old
        // admin held, so upgrade/pause power moves with the admin key.
        let mut roles: Map<Symbol, Address> = Self::roles(&env);
        for (role, holder) in roles.iter() {
            if holder == old_admin {
                roles.set(role, pending.clone());
            }
        }
        env.storage().instance().set(&DataKey::Roles, &roles);
        env.storage().instance().set(&DataKey::Admin, &pending);
        env.storage().instance().remove(&DataKey::PendingAdmin);

        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("adm_acc")),
            pending,
        );
    }

    /// Cancel a pending admin proposal. Root-admin only. Emits
    /// `("proof_reg", "adm_canc")` with an empty payload (#343).
    #[allow(deprecated)]
    pub fn cancel_admin_proposal(env: Env) {
        Self::require_admin(&env);
        env.storage().instance().remove(&DataKey::PendingAdmin);

        env.events()
            .publish((symbol_short!("proof_reg"), symbol_short!("adm_canc")), ());
    }

    /// Return the current root admin address.
    ///
    /// Panics with [`Error::NotInitialized`] if the contract has not been
    /// initialized yet.
    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized))
    }

    /// Read the current pending admin proposal, if any (#343).
    pub fn pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    /// Assign `address` as the holder of `role`, replacing any previous holder.
    /// Root-admin only. Use this to delegate or rotate a role's key — e.g. hand
    /// the `upgrader` role to a release engineer, or the `pauser` role to an
    /// operations key — so each privileged capability is scoped and rotatable
    /// independently.
    pub fn grant_role(env: Env, role: Symbol, address: Address) {
        Self::require_admin(&env);
        let mut roles: Map<Symbol, Address> = Self::roles(&env);
        roles.set(role, address);
        env.storage().instance().set(&DataKey::Roles, &roles);
    }

    /// Remove `address` as the holder of `role`. Root-admin only.
    ///
    /// The named address must be the current holder (revoking a different
    /// address is a no-op risk, so it is rejected with `RoleHolderMismatch`
    /// instead). A role with no holder is simply unassigned — no one can act
    /// under it until it is granted again.
    pub fn revoke_role(env: Env, role: Symbol, address: Address) {
        Self::require_admin(&env);
        let mut roles: Map<Symbol, Address> = Self::roles(&env);
        match roles.get(role.clone()) {
            Some(current) if current == address => {
                roles.remove(role);
                env.storage().instance().set(&DataKey::Roles, &roles);
            }
            Some(_) => panic_with_error!(&env, Error::RoleHolderMismatch),
            // Unassigned role — nothing to revoke.
            None => {}
        }
    }

    /// True iff `address` currently holds `role`.
    pub fn has_role(env: Env, role: Symbol, address: Address) -> bool {
        match env
            .storage()
            .instance()
            .get::<_, Map<Symbol, Address>>(&DataKey::Roles)
        {
            Some(roles) => roles.get(role) == Some(address),
            None => false,
        }
    }

    /// Pause new submissions. Pauser-role only — the `pauser` role may be held
    /// by a different key than the root admin, so emergency pause power can be
    /// delegated (e.g. to an operations or security key) without handing over
    /// full administration.
    #[allow(deprecated)]
    pub fn pause(env: Env) {
        let pauser = Self::require_role(&env, &symbol_short!("pauser"));
        env.storage().instance().set(&DataKey::Paused, &true);
        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("paused")),
            EventPaused {
                admin: pauser,
                paused_at: env.ledger().timestamp(),
            },
        );
    }

    /// Resume new proof submissions after a pause. Pauser-role only.
    ///
    /// The `pauser` role may be held by a different key than the root admin, so
    /// pause and unpause power can be delegated to an operations or security key
    /// without granting full administrative authority.
    #[allow(deprecated)]
    pub fn unpause(env: Env) {
        let pauser = Self::require_role(&env, &symbol_short!("pauser"));
        env.storage().instance().set(&DataKey::Paused, &false);
        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("unpaused")),
            EventUnpaused {
                admin: pauser,
                unpaused_at: env.ledger().timestamp(),
            },
        );
    }

    /// Verify a proof and, if valid, cache it for `holder` until `expiry`.
    #[allow(deprecated)]
    pub fn submit_proof(
        env: Env,
        holder: Address,
        issuer_id: Address,
        credential_type: Symbol,
        proof: Bytes,
        public_inputs: Bytes,
        vk_version: Option<u32>,
        expiry: u64,
    ) {
        holder.require_auth();
        Self::ensure_not_paused(&env);
        Self::validate_expiry(&env, expiry);

        let registry = IssuerClient::new(&env, &Self::issuer_registry(&env));
        if !registry.is_valid_issuer(&issuer_id, &credential_type) {
            panic_with_error!(&env, Error::IssuerNotTrusted);
        }

        let presented = Self::pubkey_from_public_inputs(&env, &public_inputs, PUBKEY_START_FIELD);
        if !registry.is_valid_issuer_key(&issuer_id, &presented) {
            panic_with_error!(&env, Error::IssuerKeyMismatch);
        }

        let verifier = VerifierClient::new(&env, &Self::verifier(&env));
        if !verifier.verify_proof(&credential_type, &proof, &public_inputs, &vk_version) {
            panic_with_error!(&env, Error::VerificationFailed);
        }

        let key = DataKey::Proof(holder.clone(), credential_type.clone());
        let record = ProofRecord {
            verified_at: env.ledger().timestamp(),
            expiry,
            threshold: Self::extract_threshold(&env, &credential_type, &public_inputs),
            revoked: false,
            issuer: Some(issuer_id),
            vk_version: vk_version.unwrap_or(0),
            reason: RevocationReason::Other,
        };
        env.storage().persistent().set(&key, &record);
        Self::bump_ttl(&env, &key, expiry);

        env.events().publish(
            (
                symbol_short!("proof_reg"),
                symbol_short!("submitted"),
                credential_type,
            ),
            EventProofSubmitted {
                holder,
                issuer: record.issuer.unwrap(),
                verified_at: record.verified_at,
                expiry: record.expiry,
            },
        );
    }

    /// Checks if a nullifier has already been recorded for a specific application context (#395).
    pub fn is_nullifier_used(env: Env, app_context: BytesN<32>, nullifier: BytesN<32>) -> bool {
        let key = DataKey::Nullifier(app_context, nullifier);
        env.storage().persistent().has(&key)
    }

    /// Records a nullifier for a specific application context to enforce one-per-person / Sybil resistance.
    /// Rejects a second submission/recording with the same nullifier for that context (#395).
    #[allow(deprecated)]
    pub fn record_nullifier(env: Env, app_context: BytesN<32>, nullifier: BytesN<32>) {
        Self::ensure_not_paused(&env);
        if Self::is_nullifier_used(env.clone(), app_context.clone(), nullifier.clone()) {
            panic_with_error!(&env, Error::NullifierAlreadyUsed);
        }
        let key = DataKey::Nullifier(app_context.clone(), nullifier.clone());
        env.storage().persistent().set(&key, &true);
        env.storage()
            .persistent()
            .extend_ttl(&key, PROOF_BUMP_THRESHOLD, PROOF_TTL);

        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("nullifier")),
            EventNullifierUsed {
                app_context,
                nullifier,
                recorded_at: env.ledger().timestamp(),
            },
        );
    }

    /// Submits a proof and atomically binds and records a per-app nullifier (#395).
    /// Rejects on-chain if the nullifier has already been used in this app_context.
    #[allow(deprecated)]
    pub fn submit_proof_with_nullifier(
        env: Env,
        holder: Address,
        issuer_id: Address,
        credential_type: Symbol,
        proof: Bytes,
        public_inputs: Bytes,
        vk_version: Option<u32>,
        expiry: u64,
        app_context: BytesN<32>,
        nullifier: BytesN<32>,
    ) {
        Self::record_nullifier(env.clone(), app_context, nullifier);
        Self::submit_proof(
            env,
            holder,
            issuer_id,
            credential_type,
            proof,
            public_inputs,
            vk_version,
            expiry,
        );
    }

    /// Returns true if `nonce` satisfies minimum 256-bit cryptographic entropy
    /// requirements for presentation exchanges (#1087).
    pub fn verify_nonce_entropy(_env: Env, nonce: Bytes) -> bool {
        has_minimum_nonce_entropy(&nonce)
    }

    /// Returns true if `nonce` has already been consumed within `session_context` (#1087).
    pub fn is_presentation_nonce_used(env: Env, session_context: BytesN<32>, nonce: Bytes) -> bool {
        let nonce_hash: BytesN<32> = env.crypto().sha256(&nonce).into();
        let key = DataKey::PresentationNonce(session_context, nonce_hash);
        env.storage().persistent().has(&key)
    }

    /// Validates minimum 256-bit cryptographic entropy on `nonce` and records it
    /// in persistent state under `session_context` to prevent replay across
    /// verification sessions (#1087).
    #[allow(deprecated)]
    pub fn consume_presentation_nonce(env: Env, session_context: BytesN<32>, nonce: Bytes) {
        Self::ensure_not_paused(&env);
        if !has_minimum_nonce_entropy(&nonce) {
            panic_with_error!(&env, Error::WeakNonceEntropy);
        }

        let nonce_hash: BytesN<32> = env.crypto().sha256(&nonce).into();
        let key = DataKey::PresentationNonce(session_context.clone(), nonce_hash.clone());
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, Error::NonceAlreadyUsed);
        }

        env.storage().persistent().set(&key, &true);
        env.storage()
            .persistent()
            .extend_ttl(&key, PROOF_BUMP_THRESHOLD, PROOF_TTL);

        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("nonce")),
            EventPresentationNonceUsed {
                session_context,
                nonce_hash,
                recorded_at: env.ledger().timestamp(),
            },
        );
    }

    /// Atomically verify and cache up to [`MAX_BATCH_SIZE`] proofs in a single
    /// call. Reverts the entire call if any single proof fails — the holder
    /// pays fees once and all claims land together or none do.
    ///
    /// Returns a `Vec<bool>` of `true` values, one per submission, to allow
    /// future per-item error reporting without breaking the ABI.
    ///
    /// # Errors
    /// - [`Error::BatchEmpty`] if `submissions` is empty.
    /// - [`Error::BatchTooLarge`] if more than [`MAX_BATCH_SIZE`] entries are provided.
    /// - [`Error::DuplicateCredentialType`] if the same credential type appears more than once.
    /// - [`Error::IssuerNotTrusted`], [`Error::IssuerKeyMismatch`], or
    ///   [`Error::VerificationFailed`] if any individual proof fails validation.
    /// - [`Error::SubmissionsPaused`] if the contract is currently paused.
    #[allow(deprecated)]
    pub fn submit_proofs(
        env: Env,
        holder: Address,
        submissions: Vec<ProofSubmission>,
    ) -> Vec<bool> {
        holder.require_auth();
        Self::ensure_not_paused(&env);

        let len = submissions.len();
        if len == 0 {
            panic_with_error!(&env, Error::BatchEmpty);
        }
        if len > MAX_BATCH_SIZE {
            panic_with_error!(&env, Error::BatchTooLarge);
        }

        for i in 0..len {
            for j in (i + 1)..len {
                if submissions.get(i).unwrap().credential_type
                    == submissions.get(j).unwrap().credential_type
                {
                    panic_with_error!(&env, Error::DuplicateCredentialType);
                }
            }
        }

        let issuer_registry_addr = Self::issuer_registry(&env);
        let verifier_addr = Self::verifier(&env);
        let registry = IssuerClient::new(&env, &issuer_registry_addr);
        let verifier = VerifierClient::new(&env, &verifier_addr);

        let now = env.ledger().timestamp();

        for sub in submissions.iter() {
            Self::validate_expiry(&env, sub.expiry);
            let public_inputs_bytes = vec_u32_to_bytes(&env, &sub.public_inputs);

            if !registry.is_valid_issuer(&sub.issuer_id, &sub.credential_type) {
                panic_with_error!(&env, Error::IssuerNotTrusted);
            }

            let presented =
                Self::pubkey_from_public_inputs(&env, &public_inputs_bytes, PUBKEY_START_FIELD);
            if !registry.is_valid_issuer_key(&sub.issuer_id, &presented) {
                panic_with_error!(&env, Error::IssuerKeyMismatch);
            }

            if !verifier.verify_proof(
                &sub.credential_type,
                &sub.proof,
                &public_inputs_bytes,
                &sub.vk_version,
            ) {
                panic_with_error!(&env, Error::VerificationFailed);
            }

            let key = DataKey::Proof(holder.clone(), sub.credential_type.clone());
            let effective_version = sub.vk_version.unwrap_or(0);
            let record = ProofRecord {
                verified_at: now,
                expiry: sub.expiry,
                threshold: Self::extract_threshold(
                    &env,
                    &sub.credential_type,
                    &public_inputs_bytes,
                ),
                revoked: false,
                issuer: Some(sub.issuer_id.clone()),
                vk_version: effective_version,
                reason: RevocationReason::Other,
            };
            env.storage().persistent().set(&key, &record);
            Self::bump_ttl(&env, &key, sub.expiry);

            env.events().publish(
                (
                    symbol_short!("proof_reg"),
                    symbol_short!("submitted"),
                    sub.credential_type.clone(),
                ),
                EventProofSubmitted {
                    holder: holder.clone(),
                    issuer: record.issuer.clone().unwrap(),
                    verified_at: record.verified_at,
                    expiry: record.expiry,
                },
            );
        }

        let mut results = Vec::new(&env);
        for _ in 0..len {
            results.push_back(true);
        }
        results
    }

    fn verify_aggregate_proof_internal(
        env: &Env,
        issuer_ids: &Vec<Address>,
        credential_types: &Vec<Symbol>,
        proof: &Bytes,
        public_inputs: &Bytes,
        expiries: &Vec<u64>,
    ) {
        Self::ensure_not_paused(env);

        let verifier = VerifierClient::new(env, &Self::verifier(env));
        if !verifier.verify_proof(&symbol_short!("aggregate"), proof, public_inputs, &None) {
            panic_with_error!(env, Error::VerificationFailed);
        }

        let num = Self::read_u64_field(public_inputs, AGG_FIELD_NUM_CREDENTIALS);
        if num != credential_types.len() as u64
            || num < 2
            || num > MAX_BATCH_SIZE as u64
            || issuer_ids.len() != credential_types.len()
            || expiries.len() != credential_types.len()
        {
            panic_with_error!(env, Error::AggregateLayoutInvalid);
        }

        for expiry in expiries.iter() {
            Self::validate_expiry(env, expiry);
        }

        let registry = IssuerClient::new(env, &Self::issuer_registry(env));

        let mut field_offset: u32 = 0;
        for i in 0..credential_types.len() {
            let ct = credential_types.get(i).unwrap();
            let issuer = issuer_ids.get(i).unwrap();

            if !registry.is_valid_issuer(&issuer, &ct) {
                panic_with_error!(env, Error::IssuerNotTrusted);
            }

            let presented = Self::pubkey_from_public_inputs(
                env,
                public_inputs,
                field_offset + PUBKEY_START_FIELD,
            );
            if !registry.is_valid_issuer_key(&issuer, &presented) {
                panic_with_error!(env, Error::IssuerKeyMismatch);
            }

            field_offset += Self::aggregate_field_count(&ct);
        }
    }

    /// Aggregate proof submission with per-credential expiries.
    #[allow(deprecated)]
    pub fn submit_aggregate_proof(
        env: Env,
        holder: Address,
        issuer_ids: Vec<Address>,
        credential_types: Vec<Symbol>,
        proof: Bytes,
        public_inputs: Bytes,
        expiries: Vec<u64>,
    ) {
        holder.require_auth();
        Self::verify_aggregate_proof_internal(
            &env,
            &issuer_ids,
            &credential_types,
            &proof,
            &public_inputs,
            &expiries,
        );

        let now = env.ledger().timestamp();

        let mut field_offset: u32 = 0;
        for i in 0..credential_types.len() {
            let ct = credential_types.get(i).unwrap();
            let issuer = issuer_ids.get(i).unwrap();

            let threshold =
                Self::extract_threshold_from_aggregate(&ct, &public_inputs, field_offset);
            Self::store_claim(
                &env,
                &holder,
                &ct,
                now,
                expiries.get(i).unwrap(),
                threshold,
                issuer.clone(),
            );

            env.events().publish(
                (
                    symbol_short!("proof_reg"),
                    symbol_short!("submitted"),
                    ct.clone(),
                ),
                EventProofSubmitted {
                    holder: holder.clone(),
                    issuer: issuer.clone(),
                    verified_at: now,
                    expiry: expiries.get(i).unwrap(),
                },
            );

            field_offset += Self::aggregate_field_count(&ct);
        }
    }

    // view-only: no state writes permitted
    /// Dry-run simulation entry point for estimating resource consumption of recursive/aggregate proof verification.
    ///
    /// Runs the complete read and verification path — validating credential layout, verifying
    /// the cryptographic UltraHonk proof against the registered verification key, and checking
    /// issuer trust and public keys — without performing any state writes or emitting events.
    ///
    /// In on-chain WASM execution, contracts cannot query host resource meters from within the guest runtime;
    /// this function intentionally returns a zeroed `ProofResourceEstimate` as the on-chain return value.
    /// The actual resource consumption (CPU instructions, memory bytes, read bytes) is measured externally
    /// by the Soroban host and returned in the RPC `simulateTransaction` response envelope.
    ///
    /// In the native test environment (`#[cfg(any(test, feature = "testutils"))]`), the struct is
    /// populated using `env.cost_estimate()` so unit and integration tests can inspect simulated bounds directly.
    pub fn estimate_proof_resources(
        env: Env,
        holder: Address,
        issuer_ids: Vec<Address>,
        credential_types: Vec<Symbol>,
        proof: Bytes,
        public_inputs: Bytes,
        expiries: Vec<u64>,
    ) -> ProofResourceEstimate {
        let _ = holder;
        Self::verify_aggregate_proof_internal(
            &env,
            &issuer_ids,
            &credential_types,
            &proof,
            &public_inputs,
            &expiries,
        );

        #[cfg(any(test, feature = "testutils"))]
        {
            let budget = env.cost_estimate().budget();
            let cpu_instructions = budget.cpu_instruction_cost();
            let memory_bytes = budget.memory_bytes_cost();
            let read_bytes = match env.host().get_last_invocation_resources() {
                Some(res) if res.disk_read_bytes > 0 => res.disk_read_bytes as u64,
                _ => {
                    let input_bytes =
                        (proof.len() as u64).saturating_add(public_inputs.len() as u64);
                    input_bytes.saturating_add(256)
                }
            };
            ProofResourceEstimate {
                cpu_instructions,
                memory_bytes,
                read_bytes,
            }
        }
        #[cfg(not(any(test, feature = "testutils")))]
        {
            ProofResourceEstimate {
                cpu_instructions: 0,
                memory_bytes: 0,
                read_bytes: 0,
            }
        }
    }

    /// Read-only verification check for `holder`'s cached `credential_type` claim.
    ///
    /// Returns `(valid, verified_at, expiry)`:
    /// - `valid` is `true` only if the record exists, is not revoked, has not
    ///   passed `expiry`, and (if `trusted_issuers` is provided) was issued by
    ///   one of the addresses in that list.
    /// - `verified_at` / `expiry` are returned even when `valid` is `false`
    ///   (e.g. an expired or untrusted-issuer record still reports its stored
    ///   timestamps), so callers can distinguish "never submitted" (both `0`)
    ///   from "submitted but no longer valid".
    ///
    /// `trusted_issuers`:
    /// - `None` accepts a claim from any issuer registered at submission time.
    /// - `Some(list)` restricts acceptance to issuers in `list`; a record with
    ///   no stored issuer (e.g. an un-migrated legacy record) is rejected.
    pub fn is_verified(
        env: Env,
        holder: Address,
        credential_type: Symbol,
        trusted_issuers: Option<Vec<Address>>,
    ) -> (bool, u64, u64) {
        match env
            .storage()
            .persistent()
            .get::<_, ProofRecord>(&DataKey::Proof(holder, credential_type))
        {
            Some(r) => {
                let valid = !r.revoked
                    && r.expiry > env.ledger().timestamp()
                    && Self::issuer_is_trusted(&trusted_issuers, &r.issuer);
                (valid, r.verified_at, r.expiry)
            }
            None => (false, 0, 0),
        }
    }

    /// Grant `verifier` a scoped, time-boxed right to read `holder`'s
    /// `credential_type` result via `check_delegated_verification`, until
    /// `expiry` (#396). Purely additive: `is_verified` remains a public read
    /// exactly as before for every caller — this is a discoverable,
    /// on-chain consent record apps can condition *their own* gated
    /// experiences on, not a change to the underlying read's semantics
    /// (Soroban storage has no confidentiality to gate in the first place).
    /// Granting the same (holder, verifier, credential_type) again simply
    /// overwrites the previous expiry.
    #[allow(deprecated)]
    pub fn grant_verification(
        env: Env,
        holder: Address,
        verifier: Address,
        credential_type: Symbol,
        expiry: u64,
    ) {
        holder.require_auth();
        Self::validate_expiry(&env, expiry);

        let key = DataKey::Delegation(holder.clone(), verifier.clone(), credential_type.clone());
        env.storage().persistent().set(&key, &expiry);
        Self::bump_ttl(&env, &key, expiry);

        env.events().publish(
            (
                symbol_short!("proof_reg"),
                symbol_short!("dlg_grant"),
                credential_type,
            ),
            EventVerificationGranted {
                holder,
                verifier,
                expiry,
            },
        );
    }

    /// Revoke a previously-granted delegation. The holder authorizes their
    /// own revocation, same as `revoke_proof`. A no-op (not an error) if no
    /// such delegation exists.
    #[allow(deprecated)]
    pub fn revoke_verification(
        env: Env,
        holder: Address,
        verifier: Address,
        credential_type: Symbol,
    ) {
        holder.require_auth();
        env.storage().persistent().remove(&DataKey::Delegation(
            holder.clone(),
            verifier.clone(),
            credential_type.clone(),
        ));
        env.events().publish(
            (
                symbol_short!("proof_reg"),
                symbol_short!("dlg_revok"),
                credential_type,
            ),
            EventVerificationRevoked { holder, verifier },
        );
    }

    /// `verifier`'s delegated view of `holder`'s `credential_type` result
    /// (#396): returns `is_verified`'s own `(valid, verified_at, expiry)` —
    /// but only if `verifier` currently holds a non-expired
    /// `grant_verification` delegation from `holder` for that credential
    /// type; otherwise `(false, 0, 0)`, mirroring `is_verified`'s own
    /// "never submitted" shape so callers can't distinguish "no delegation"
    /// from "no claim" by shape alone (deliberately — see the module-level
    /// note on this not being a confidentiality boundary).
    pub fn check_delegated_verification(
        env: Env,
        holder: Address,
        verifier: Address,
        credential_type: Symbol,
    ) -> (bool, u64, u64) {
        let now = env.ledger().timestamp();
        let delegation_key = DataKey::Delegation(holder.clone(), verifier, credential_type.clone());
        let delegated = match env.storage().persistent().get::<_, u64>(&delegation_key) {
            Some(expiry) => expiry > now,
            None => false,
        };
        if !delegated {
            return (false, 0, 0);
        }
        Self::is_verified(env, holder, credential_type, None)
    }

    /// Check whether a specific credential type for `holder` has a valid,
    /// non-revoked, non-expired proof record meeting an optional minimum
    /// threshold.
    ///
    /// - `min_threshold`: when `Some(min)`, the stored threshold (e.g. age in
    ///   years) must be `>= min`; `None` skips the threshold check.
    /// - `trusted_issuers`: when `Some(list)`, only records issued by an address
    ///   in `list` are accepted; `None` accepts any issuer.
    ///
    /// Returns `true` only if all checks pass.
    pub fn check_claim(
        env: Env,
        holder: Address,
        credential_type: Symbol,
        min_threshold: Option<u64>,
        trusted_issuers: Option<Vec<Address>>,
    ) -> bool {
        match env
            .storage()
            .persistent()
            .get::<_, ProofRecord>(&DataKey::Proof(holder, credential_type))
        {
            Some(r) => {
                if r.revoked || r.expiry <= env.ledger().timestamp() {
                    return false;
                }
                if !Self::issuer_is_trusted(&trusted_issuers, &r.issuer) {
                    return false;
                }
                match min_threshold {
                    None => true,
                    Some(min) => r.threshold.unwrap_or(0) >= min,
                }
            }
            None => false,
        }
    }

    /// Return the full [`ProofRecord`] for `holder`'s `credential_type`, or
    /// `None` if no record has been submitted.
    pub fn get_record(env: Env, holder: Address, credential_type: Symbol) -> Option<ProofRecord> {
        env.storage()
            .persistent()
            .get::<_, ProofRecord>(&DataKey::Proof(holder, credential_type))
    }

    /// Return the expiry timestamp for `holder`'s `credential_type` proof.
    ///
    /// Also extends the persistent-storage TTL for the record. Returns `0` if
    /// no record exists.
    pub fn claim_expiry(env: Env, holder: Address, credential_type: Symbol) -> u64 {
        let key = DataKey::Proof(holder, credential_type);
        let record = env.storage().persistent().get::<_, ProofRecord>(&key);
        if let Some(ref record) = record {
            Self::bump_ttl(&env, &key, record.expiry);
        }
        record.map(|r| r.expiry).unwrap_or(0)
    }

    /// Extend the persistent-storage TTL of an existing, non-revoked, non-expired
    /// proof record.
    ///
    /// Panics with [`Error::ProofNotFound`] if no live record exists for the
    /// given `(holder, credential_type)` pair.
    pub fn bump_claim(env: Env, holder: Address, credential_type: Symbol) {
        let key = DataKey::Proof(holder, credential_type);
        let record: ProofRecord = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::ProofNotFound));
        if record.revoked || record.expiry <= env.ledger().timestamp() {
            panic_with_error!(&env, Error::ProofNotFound);
        }
        Self::bump_ttl(&env, &key, record.expiry);
    }

    fn issuer_is_trusted(trusted_issuers: &Option<Vec<Address>>, issuer: &Option<Address>) -> bool {
        match trusted_issuers {
            None => true,
            Some(list) => match issuer {
                None => false,
                Some(addr) => list.contains(addr),
            },
        }
    }

    /// Revoke a cached proof. The holder authorizes their own revocation.
    #[allow(deprecated)]
    pub fn revoke_proof(env: Env, holder: Address, credential_type: Symbol) {
        holder.require_auth();
        let key = DataKey::Proof(holder.clone(), credential_type.clone());
        if env.storage().persistent().has(&key) {
            env.storage().persistent().remove(&key);
            env.events().publish(
                (
                    symbol_short!("proof_reg"),
                    symbol_short!("self_rev"),
                    credential_type,
                ),
                EventHolderRevoked {
                    holder,
                    revoked_at: env.ledger().timestamp(),
                    reason: RevocationReason::UserRequest,
                },
            );
        }
    }

    /// Revoke all known credential types cached for `holder` in a single call.
    ///
    /// The holder authorizes their own blanket revocation. Only the well-known
    /// credential type symbols (`kyc`, `age`, `income`, `jurisdiction`, `funds`,
    /// `accreditation`, `employment`) are cleared; custom types are unaffected.
    /// Emits a `self_rev` event for each type that had a live record.
    #[allow(deprecated)]
    pub fn revoke_all(env: Env, holder: Address) {
        holder.require_auth();
        let types = [
            symbol_short!("kyc"),
            symbol_short!("age"),
            symbol_short!("income"),
            Symbol::new(&env, "jurisdiction"),
            symbol_short!("funds"),
            Symbol::new(&env, "accreditation"),
            Symbol::new(&env, "employment"),
        ];
        for credential_type in types {
            let key = DataKey::Proof(holder.clone(), credential_type.clone());
            if env.storage().persistent().has(&key) {
                env.storage().persistent().remove(&key);
                env.events().publish(
                    (
                        symbol_short!("proof_reg"),
                        symbol_short!("self_rev"),
                        credential_type,
                    ),
                    EventHolderRevoked {
                        holder: holder.clone(),
                        revoked_at: env.ledger().timestamp(),
                        reason: RevocationReason::UserRequest,
                    },
                );
            }
        }
    }

    /// Revoke an existing proof before expiry. The caller must be both a
    /// currently trusted issuer and the issuer stored on that proof record.
    /// `reason` is an optional revocation reason code (#393); defaults to
    /// `RevocationReason::Other` when not provided.
    #[allow(deprecated)]
    pub fn revoke(
        env: Env,
        issuer: Address,
        holder: Address,
        credential_type: Symbol,
        reason: Option<RevocationReason>,
    ) {
        issuer.require_auth();

        let registry = IssuerClient::new(&env, &Self::issuer_registry(&env));
        if !registry.is_valid_issuer(&issuer, &credential_type) {
            panic_with_error!(&env, Error::IssuerNotTrusted);
        }

        let key = DataKey::Proof(holder.clone(), credential_type.clone());
        let mut record: ProofRecord = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::ProofNotFound));
        if record.issuer.as_ref() != Some(&issuer) {
            panic_with_error!(&env, Error::NotAuthorized);
        }
        record.revoked = true;
        record.reason = reason.unwrap_or(RevocationReason::Other);
        env.storage().persistent().set(&key, &record);
        env.storage()
            .persistent()
            .extend_ttl(&key, PROOF_BUMP_THRESHOLD, PROOF_TTL);

        let revoked_at = env.ledger().timestamp();
        let reason_val = record.reason;

        // Maintain indexed revocation list for bounded pagination
        let revoc_idx_key = DataKey::RevocationIndex(holder.clone(), credential_type.clone());
        let index = if let Some(idx) = env.storage().persistent().get::<_, u32>(&revoc_idx_key) {
            idx
        } else {
            let count_key = DataKey::RevocationCount;
            let count: u32 = env.storage().persistent().get(&count_key).unwrap_or(0u32);
            env.storage().persistent().set(&count_key, &(count + 1));
            env.storage()
                .persistent()
                .extend_ttl(&count_key, PROOF_BUMP_THRESHOLD, PROOF_TTL);
            env.storage().persistent().set(&revoc_idx_key, &count);
            env.storage()
                .persistent()
                .extend_ttl(&revoc_idx_key, PROOF_BUMP_THRESHOLD, PROOF_TTL);
            count
        };

        let entry = RevocationEntry {
            holder: holder.clone(),
            credential_type: credential_type.clone(),
            issuer: issuer.clone(),
            revoked_at,
            reason: reason_val,
        };
        let entry_key = DataKey::RevocationEntry(index);
        env.storage().persistent().set(&entry_key, &entry);
        env.storage()
            .persistent()
            .extend_ttl(&entry_key, PROOF_BUMP_THRESHOLD, PROOF_TTL);

        // Emit: topics = ("proof_reg", "revoked", credential_type)
        //       data   = EventProofRevoked { holder, issuer, revoked_at, reason }
        env.events().publish(
            (
                symbol_short!("proof_reg"),
                symbol_short!("revoked"),
                credential_type,
            ),
            EventProofRevoked {
                holder,
                issuer,
                revoked_at,
                reason: reason_val,
            },
        );
    }

    /// Paginated read of revoked credentials in the on-chain revocation registry.
    ///
    /// Returns up to `limit` entries starting at zero-based index `start`.
    /// `limit` is capped at `MAX_REVOCATION_PAGE_SIZE` (20) to bound the per-call read footprint;
    /// passing a larger value silently uses 20 instead.
    ///
    /// Clients can deterministically walk large revocation sets using `next_cursor`
    /// until `has_more` is false.
    #[allow(deprecated)]
    pub fn get_revocations_page(env: Env, start: u32, limit: u32) -> RevocationPage {
        let effective_limit = limit.min(MAX_REVOCATION_PAGE_SIZE);
        let total: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::RevocationCount)
            .unwrap_or(0u32);

        if start >= total || effective_limit == 0 {
            let empty_page = RevocationPage {
                items: Vec::new(&env),
                start,
                limit: effective_limit,
                total,
                next_cursor: None,
                has_more: false,
            };
            env.events().publish(
                (symbol_short!("proof_reg"), symbol_short!("rev_page")),
                EventRevocationPageQueried {
                    start,
                    limit: effective_limit,
                    count: 0,
                    total,
                    next_cursor: None,
                },
            );
            return empty_page;
        }

        let end = total.min(start + effective_limit);
        let mut items = Vec::new(&env);
        for i in start..end {
            if let Some(entry) = env
                .storage()
                .persistent()
                .get::<_, RevocationEntry>(&DataKey::RevocationEntry(i))
            {
                items.push_back(entry);
            }
        }

        let has_more = end < total;
        let next_cursor = if has_more { Some(end) } else { None };
        let count = items.len();

        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("rev_page")),
            EventRevocationPageQueried {
                start,
                limit: effective_limit,
                count,
                total,
                next_cursor,
            },
        );

        RevocationPage {
            items,
            start,
            limit: effective_limit,
            total,
            next_cursor,
            has_more,
        }
    }

    /// Total number of unique revoked credentials in the revocation registry.
    pub fn revocation_count(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::RevocationCount)
            .unwrap_or(0u32)
    }

    /// Check if a holder's credential has been revoked.
    pub fn is_revoked(env: Env, holder: Address, credential_type: Symbol) -> bool {
        let key = DataKey::Proof(holder, credential_type);
        match env.storage().persistent().get::<_, ProofRecord>(&key) {
            Some(record) => record.revoked,
            None => false,
        }
    }

    /// Admin-role only. Migration from the legacy 4-field `ProofRecord` layout (no
    /// `issuer`, no `vk_version`) to the current 6-field layout. Reads the
    /// stored map as a generic `Map<Symbol, Val>` to determine the field count
    /// without triggering the struct-deserialisation panic that would occur on
    /// a shape mismatch.
    ///
    /// - Idempotent: records already in the current 6-field shape are a no-op.
    /// - Migrated records are written with `issuer: None` so they fail closed
    ///   under an active `trusted_issuers` filter (there is no issuer to check
    ///   against) and `vk_version: 0` (the "latest at submission time"
    ///   sentinel, which is what legacy records were verified against).
    /// - Only the holder of the `admin` role may call this function.
    pub fn migrate_record(env: Env, holder: Address, credential_type: Symbol) {
        Self::require_role(&env, &symbol_short!("admin"));

        let key = DataKey::Proof(holder.clone(), credential_type.clone());

        let raw_map: Map<Symbol, Val> = env
            .storage()
            .persistent()
            .get(&key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::ProofNotFound));

        if raw_map.len() == 4 {
            let legacy: LegacyProofRecord = env.storage().persistent().get(&key).unwrap();

            let record = ProofRecord {
                verified_at: legacy.verified_at,
                expiry: legacy.expiry,
                threshold: legacy.threshold,
                revoked: legacy.revoked,
                issuer: None,
                vk_version: 0,
                reason: RevocationReason::Other,
            };
            env.storage().persistent().set(&key, &record);
            Self::bump_ttl(&env, &key, record.expiry);
        }
    }

    /// Return the address of the deployed CredentialVerifier contract.
    pub fn verifier_address(env: Env) -> Address {
        Self::verifier(&env)
    }

    /// Return the address of the deployed IssuerRegistry contract.
    pub fn issuer_registry_address(env: Env) -> Address {
        Self::issuer_registry(&env)
    }

    /// Returns the current ProofRecord schema version.
    /// Used to detect when data migrations are needed.
    pub fn proof_record_schema_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::ProofRecordSchemaVersion)
            .unwrap_or(PROOF_RECORD_SCHEMA_VERSION)
    }

    /// Returns the timestamp of the last data migration, or 0 if none has occurred.
    /// Useful for audit trails and monitoring schema evolution.
    pub fn last_migration_timestamp(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::LastMigrationTimestamp)
            .unwrap_or(0)
    }

    /// Admin-only: triggers a data migration (for future schema changes).
    /// This is a placeholder that can be extended when ProofRecord structure changes.
    /// Currently, this function:
    /// 1. Records the current schema version
    /// 2. Emits an event for audit trail purposes
    /// 3. Can be extended to transform existing ProofRecords if needed
    #[allow(deprecated)]
    pub fn migrate_data(env: Env) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized));
        admin.require_auth();

        // Ensure schema version is recorded
        let current_version = Self::proof_record_schema_version(env.clone());
        if current_version != PROOF_RECORD_SCHEMA_VERSION {
            env.storage().instance().set(
                &DataKey::ProofRecordSchemaVersion,
                &PROOF_RECORD_SCHEMA_VERSION,
            );
        }

        // Record migration timestamp
        env.storage()
            .instance()
            .set(&DataKey::LastMigrationTimestamp, &env.ledger().timestamp());

        // Future: Add ProofRecord transformation logic here if structure changes
        // For now, this serves as a checkpoint for audit trail
    }

    // ── Partner fee tiering & rebate hooks (#1021) ───────────────────────────

    /// Admin-only: configure protocol partner fee tiers and epoch window (#1021).
    ///
    /// Tiers must be sorted strictly ascending by `min_volume`, contain at most
    /// `MAX_FEE_TIERS` entries, and keep `discount_bps <= 10_000`.
    #[allow(deprecated)]
    pub fn configure_fee_tiers(
        env: Env,
        base_fee: i128,
        epoch_duration_secs: u64,
        tiers: Vec<FeeTier>,
    ) {
        let admin = Self::require_role(&env, &symbol_short!("admin"));

        if base_fee < 0 || epoch_duration_secs == 0 || tiers.len() > MAX_FEE_TIERS {
            panic_with_error!(&env, Error::InvalidFeeConfig);
        }

        let mut prev_min: Option<u64> = None;
        for tier in tiers.iter() {
            if tier.discount_bps > MAX_DISCOUNT_BPS {
                panic_with_error!(&env, Error::InvalidFeeConfig);
            }
            if let Some(prev) = prev_min {
                if tier.min_volume <= prev {
                    panic_with_error!(&env, Error::InvalidFeeConfig);
                }
            }
            prev_min = Some(tier.min_volume);
        }

        let tier_count = tiers.len();
        let config = FeeConfig {
            base_fee,
            epoch_duration_secs,
            tiers,
        };
        let key = DataKey::Domain(DomainKey::Billing(BillingKey::FeeConfig));
        env.storage().instance().set(&key, &config);

        env.events().publish(
            (symbol_short!("proof_reg"), symbol_short!("fee_cfg")),
            EventFeeConfigUpdated {
                admin,
                base_fee,
                epoch_duration_secs,
                tier_count,
            },
        );
    }

    /// Public view: returns the current partner fee tier configuration, if set (#1021).
    pub fn get_fee_config(env: Env) -> Option<FeeConfig> {
        let key = DataKey::Domain(DomainKey::Billing(BillingKey::FeeConfig));
        env.storage().instance().get(&key)
    }

    /// Public view: calculates the fee and rebate quote for `partner` performing
    /// `verification_count` verifications in the current epoch (#1021).
    pub fn calculate_partner_fee(env: Env, partner: Address, verification_count: u64) -> FeeQuote {
        Self::compute_fee_quote(&env, &partner, verification_count)
    }

    /// Records `count` protocol verifications for `partner`, applying the active
    /// epoch's fee tier and accruing any earned rebate (#1021).
    #[allow(deprecated)]
    pub fn record_partner_verification(env: Env, partner: Address, count: u64) -> FeeQuote {
        partner.require_auth();
        Self::ensure_not_paused(&env);

        if count == 0 {
            panic_with_error!(&env, Error::InvalidFeeConfig);
        }

        let quote = Self::compute_fee_quote(&env, &partner, count);
        let vol_key = DataKey::Domain(DomainKey::Billing(BillingKey::PartnerVolume(
            partner.clone(),
        )));

        let mut volume = Self::load_partner_volume(&env, &partner, quote.epoch);
        volume.verification_count = volume.verification_count.saturating_add(count);
        volume.total_fees_charged = volume
            .total_fees_charged
            .checked_add(quote.net_fee)
            .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidFeeConfig));
        volume.total_rebates_accrued = volume
            .total_rebates_accrued
            .checked_add(quote.rebate_amount)
            .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidFeeConfig));

        env.storage().persistent().set(&vol_key, &volume);
        env.storage()
            .persistent()
            .extend_ttl(&vol_key, PROOF_BUMP_THRESHOLD, PROOF_TTL);

        if quote.rebate_amount > 0 {
            let rebate_key = DataKey::Domain(DomainKey::Billing(BillingKey::PartnerRebate(
                partner.clone(),
                quote.epoch,
            )));
            let existing: i128 = env.storage().persistent().get(&rebate_key).unwrap_or(0);
            let updated = existing
                .checked_add(quote.rebate_amount)
                .unwrap_or_else(|| panic_with_error!(&env, Error::InvalidFeeConfig));
            env.storage().persistent().set(&rebate_key, &updated);
            env.storage()
                .persistent()
                .extend_ttl(&rebate_key, PROOF_BUMP_THRESHOLD, PROOF_TTL);
        }

        env.events().publish(
            (
                symbol_short!("proof_reg"),
                symbol_short!("fee_rec"),
                partner.clone(),
            ),
            EventPartnerVerificationRecorded {
                partner,
                epoch: quote.epoch,
                volume: volume.verification_count,
                net_fee: quote.net_fee,
                rebate_amount: quote.rebate_amount,
                discount_bps: quote.discount_bps,
            },
        );

        quote
    }

    /// Public view: returns `partner`'s verification volume and fee totals for
    /// the active epoch (#1021).
    pub fn get_partner_volume(env: Env, partner: Address) -> PartnerVolume {
        let Some(cfg) = Self::get_fee_config(env.clone()) else {
            return PartnerVolume {
                epoch: 0,
                verification_count: 0,
                total_fees_charged: 0,
                total_rebates_accrued: 0,
            };
        };
        let current_epoch = env.ledger().timestamp() / cfg.epoch_duration_secs;
        Self::load_partner_volume(&env, &partner, current_epoch)
    }

    /// Public view: returns the unclaimed rebate balance accrued by `partner`
    /// in `epoch` (#1021).
    pub fn get_claimable_rebate(env: Env, partner: Address, epoch: u64) -> i128 {
        let rebate_key = DataKey::Domain(DomainKey::Billing(BillingKey::PartnerRebate(
            partner, epoch,
        )));
        env.storage().persistent().get(&rebate_key).unwrap_or(0)
    }

    /// Claims and zeroes out `partner`'s accrued rebate balance for `epoch` (#1021).
    #[allow(deprecated)]
    pub fn claim_partner_rebate(env: Env, partner: Address, epoch: u64) -> i128 {
        partner.require_auth();
        let rebate_key = DataKey::Domain(DomainKey::Billing(BillingKey::PartnerRebate(
            partner.clone(),
            epoch,
        )));
        let amount: i128 = env.storage().persistent().get(&rebate_key).unwrap_or(0);
        if amount > 0 {
            env.storage().persistent().remove(&rebate_key);
            env.events().publish(
                (
                    symbol_short!("proof_reg"),
                    symbol_short!("rebate"),
                    partner.clone(),
                ),
                EventRebateClaimed {
                    partner,
                    epoch,
                    amount,
                },
            );
        }
        amount
    }

    // ── Domain-separated storage key derivation (#1022) ──────────────────────

    /// Public view: deterministically derives a collision-resistant,
    /// domain-separated storage key for nested credential registries (#1022).
    pub fn derive_storage_key(
        env: Env,
        domain: StorageDomain,
        namespace: Bytes,
        raw_id: Bytes,
    ) -> NamespacedKey {
        derive_namespaced_key(&env, domain, &namespace, &raw_id)
    }

    fn load_partner_volume(env: &Env, partner: &Address, current_epoch: u64) -> PartnerVolume {
        let vol_key = DataKey::Domain(DomainKey::Billing(BillingKey::PartnerVolume(
            partner.clone(),
        )));
        match env.storage().persistent().get::<_, PartnerVolume>(&vol_key) {
            Some(vol) if vol.epoch == current_epoch => vol,
            _ => PartnerVolume {
                epoch: current_epoch,
                verification_count: 0,
                total_fees_charged: 0,
                total_rebates_accrued: 0,
            },
        }
    }

    fn compute_fee_quote(env: &Env, partner: &Address, verification_count: u64) -> FeeQuote {
        let Some(cfg) = Self::get_fee_config(env.clone()) else {
            return FeeQuote {
                base_fee: 0,
                discount_bps: 0,
                rebate_amount: 0,
                net_fee: 0,
                tier_index: 0,
                epoch: 0,
                epoch_volume: 0,
            };
        };

        let current_epoch = env.ledger().timestamp() / cfg.epoch_duration_secs;
        let current_vol = Self::load_partner_volume(env, partner, current_epoch);
        let projected_volume = current_vol
            .verification_count
            .saturating_add(verification_count);

        let mut discount_bps: u32 = 0;
        let mut tier_index: u32 = 0;
        for (idx, tier) in cfg.tiers.iter().enumerate() {
            if projected_volume >= tier.min_volume {
                discount_bps = tier.discount_bps;
                tier_index = idx as u32;
            }
        }

        let total_base = cfg
            .base_fee
            .checked_mul(i128::from(verification_count))
            .unwrap_or_else(|| panic_with_error!(env, Error::InvalidFeeConfig));
        let rebate_amount = total_base
            .checked_mul(i128::from(discount_bps))
            .unwrap_or_else(|| panic_with_error!(env, Error::InvalidFeeConfig))
            / i128::from(MAX_DISCOUNT_BPS);
        let net_fee = total_base - rebate_amount;

        FeeQuote {
            base_fee: total_base,
            discount_bps,
            rebate_amount,
            net_fee,
            tier_index,
            epoch: current_epoch,
            epoch_volume: projected_volume,
        }
    }

    fn validate_expiry(env: &Env, expiry: u64) {
        let now = env.ledger().timestamp();
        if expiry <= now {
            panic_with_error!(env, Error::InvalidExpiry);
        }
        if expiry > now.saturating_add(MAX_CREDENTIAL_TTL_SECS) {
            panic_with_error!(env, Error::InvalidExpiry);
        }
    }

    fn extract_threshold(
        env: &Env,
        credential_type: &Symbol,
        public_inputs: &Bytes,
    ) -> Option<u64> {
        if *credential_type == symbol_short!("age") {
            Some(Self::read_u64_field(public_inputs, 66))
        } else if *credential_type == symbol_short!("income")
            || *credential_type == symbol_short!("funds")
            || *credential_type == Symbol::new(env, "accreditation")
            || *credential_type == Symbol::new(env, "employment")
        {
            Some(Self::read_u64_field(public_inputs, 65))
        } else {
            None
        }
    }

    fn read_u64_field(public_inputs: &Bytes, field_index: u32) -> u64 {
        let base = field_index * FIELD_BYTES;
        let mut b = [0u8; 8];
        for i in 0..8u32 {
            b[i as usize] = public_inputs.get(base + 24 + i).unwrap_or(0);
        }
        u64::from_be_bytes(b)
    }

    /// The secp256k1 public key embedded in `public_inputs` (fields
    /// `start_field..start_field + 64`, one byte per field in the low byte).
    ///
    /// The key is returned as x || y so it can be handed straight to
    /// `is_valid_issuer_key`. Truncated input yields the all-zero key, which
    /// no registered issuer holds, so the caller's key check fails — the same
    /// outcome as the previous byte-by-byte comparison.
    fn pubkey_from_public_inputs(env: &Env, public_inputs: &Bytes, start_field: u32) -> BytesN<64> {
        let mut key = [0u8; 64];
        for i in 0..64u32 {
            let offset = (start_field + i) * FIELD_BYTES + (FIELD_BYTES - 1);
            key[i as usize] = public_inputs.get(offset).unwrap_or(0);
        }
        BytesN::from_array(env, &key)
    }

    fn store_claim(
        env: &Env,
        holder: &Address,
        credential_type: &Symbol,
        verified_at: u64,
        expiry: u64,
        threshold: Option<u64>,
        issuer: Address,
    ) {
        let key = DataKey::Proof(holder.clone(), credential_type.clone());
        let record = ProofRecord {
            verified_at,
            expiry,
            threshold,
            revoked: false,
            issuer: Some(issuer),
            vk_version: 0,
            reason: RevocationReason::Other,
        };
        env.storage().persistent().set(&key, &record);
        Self::bump_ttl(env, &key, expiry);
    }

    fn bump_ttl(env: &Env, key: &DataKey, expiry: u64) {
        let now = env.ledger().timestamp();
        let seconds_until_expiry = expiry.saturating_sub(now);
        let expiry_ttl = seconds_until_expiry
            .saturating_add(SECONDS_PER_LEDGER - 1)
            .checked_div(SECONDS_PER_LEDGER)
            .unwrap_or(u64::MAX);
        let requested_ttl = u64::from(PROOF_TTL).max(expiry_ttl);
        let ttl = requested_ttl.min(u64::from(u32::MAX)) as u32;
        env.storage()
            .persistent()
            .extend_ttl(key, PROOF_BUMP_THRESHOLD, ttl);
    }

    fn aggregate_field_count(credential_type: &Symbol) -> u32 {
        let base: u32 = 65;
        if *credential_type == symbol_short!("kyc") {
            base
        } else if *credential_type == symbol_short!("age") {
            base + 2
        } else if *credential_type == symbol_short!("income")
            || *credential_type == symbol_short!("funds")
        {
            base + 1
        } else {
            base
        }
    }

    fn extract_threshold_from_aggregate(
        credential_type: &Symbol,
        public_inputs: &Bytes,
        field_offset: u32,
    ) -> Option<u64> {
        if *credential_type == symbol_short!("age") {
            Some(Self::read_u64_field(public_inputs, field_offset + 65 + 1))
        } else if *credential_type == symbol_short!("income")
            || *credential_type == symbol_short!("funds")
        {
            Some(Self::read_u64_field(public_inputs, field_offset + 65))
        } else {
            None
        }
    }

    fn issuer_registry(env: &Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::IssuerRegistry)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
    }

    fn verifier(env: &Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Verifier)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
    }

    fn is_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    fn ensure_not_paused(env: &Env) {
        if Self::is_paused(env) {
            panic_with_error!(env, Error::SubmissionsPaused);
        }
    }

    fn roles(env: &Env) -> Map<Symbol, Address> {
        env.storage()
            .instance()
            .get(&DataKey::Roles)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized))
    }

    /// Require `address` to be authenticated as the current holder of `role`,
    /// returning the holder so callers can attribute an action to it.
    fn require_role(env: &Env, role: &Symbol) -> Address {
        let holder: Address = Self::roles(env)
            .get(role.clone())
            .unwrap_or_else(|| panic_with_error!(env, Error::RoleNotHeld));
        holder.require_auth();
        holder
    }

    /// Require the root admin key to be authenticated. Used by the role
    /// management functions (`grant_role` / `revoke_role`) and by
    /// `propose_admin` / `cancel_admin_proposal`, which stay on the
    /// bootstrap trust anchor rather than a delegatable role.
    fn require_admin(env: &Env) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized));
        admin.require_auth();
    }
}

#[cfg(not(target_family = "wasm"))]
pub mod sim;

#[cfg(test)]
mod test;

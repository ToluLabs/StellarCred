#![no_std]
//! CredentialVerifier
//!
//! Stateless cryptographic gateway. A single `verify_proof` entry point accepts
//! any credential type — it looks up the VK by Symbol from persistent storage
//! and runs the UltraHonk verifier. Adding a new credential type requires only
//! calling `set_vk` with the new circuit's VK; no contract changes or redeploy.
//!
//! Verification keys are set by an admin (one VK per credential circuit). Each VK
//! is tied to a specific Noir circuit and must be produced with the same `bb`
//! version used to generate proofs (Barretenberg v0.87.0 / Noir 1.0.0-beta.9).
//! `proof` and `public_inputs` are the opaque byte blobs emitted by `bb`.
//!
//! Privileged actions are governed by role-based access control (RBAC): the
//! constructor seeds the `admin` role with the deployer address, and each
//! privileged function is guarded by the role it maps to (`set_vk`,
//! `deprecate_version`, `refresh_latest_version_ttl` → `admin`). Roles are
//! stored as a `Map<Symbol, Address>` (role name → current holder); the root
//! admin can delegate or rotate holders via `grant_role` / `revoke_role`, and
//! anyone can query membership with `has_role`.
//!
//! Admin transfer is two-step (#342): the root admin calls `propose_admin`
//! with the incoming address, and that address must call `accept_admin` to
//! take over. On acceptance, the accepted address becomes the new root admin
//! AND inherits every role the outgoing admin held — a wholesale governance
//! transfer. A pending proposal can be overwritten by another `propose_admin`
//! or cleared with `cancel_admin_proposal`.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, crypto::bn254::Bn254G1Affine,
    panic_with_error, symbol_short, Address, Bytes, BytesN, Env, Map, Symbol, Vec,
};
use ultrahonk_soroban_verifier::{
    types::PAIRING_POINTS_SIZE, utils::load_proof, UltraHonkVerifier, PROOF_BYTES,
};

/// Byte length of a single serialized BN254 scalar public input (big-endian).
const PUBLIC_INPUT_FIELD_BYTES: u32 = 32;
/// Maximum number of public-input field elements accepted on-chain (#1018).
/// Comfortably above every circuit (including aggregate proofs) while bounding
/// host reads and preventing DoS from oversized attacker-supplied blobs.
const MAX_PUBLIC_INPUT_FIELDS: u32 = 1024;
/// Maximum byte length of `public_inputs` accepted by `verify_proof`.
const MAX_PUBLIC_INPUT_BYTES: u32 = MAX_PUBLIC_INPUT_FIELDS * PUBLIC_INPUT_FIELD_BYTES;

/// BN254 scalar-field modulus `r`, big-endian. Every serialized 32-byte public
/// input must be strictly below `r` so it represents a canonical scalar in `Fr`
/// before reaching the verifier's scalar arithmetic routines (#1018).
const BN254_FR_MODULUS_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

/// Byte length of the VK header (four big-endian `u64`s) that precedes the
/// G1 commitments.
const VK_HEADER_BYTES: u32 = 32;
/// Number of G1 commitments in a VK, and the serialized size of each.
const VK_NUM_POINTS: u32 = 27;
const VK_POINT_BYTES: u32 = 64;

/// BN254 base-field modulus, big-endian. A serialized coordinate must be
/// strictly below it (which also guarantees the two host flag bits are clear).
const BN254_FP_MODULUS_BE: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x97, 0x81, 0x6a, 0x91, 0x68, 0x71, 0xca, 0x8d, 0x3c, 0x20, 0x8c, 0x16, 0xd8, 0x7c, 0xfd, 0x47,
];

/// True when `point` is a valid BN254 G1 point (point at infinity included).
///
/// `Bn254::g1_is_on_curve` only returns `false` for a canonical encoding that
/// is off the curve; for a non-canonical coordinate (>= the field modulus, or
/// flag bits set) the host fails the whole call with `Crypto/InvalidInput`.
/// Canonicality is therefore checked first so that no byte string can reach
/// the host check in a form that would abort the invocation.
fn g1_point_valid(env: &Env, point: &Bn254G1Affine) -> bool {
    let bytes = point.to_array();
    bytes[..32] < BN254_FP_MODULUS_BE[..]
        && bytes[32..] < BN254_FP_MODULUS_BE[..]
        && env.crypto().bn254().g1_is_on_curve(point)
}

/// True when every G1 commitment in the VK blob is a valid BN254 point.
///
/// The verifier crate parses VK commitments without validating them, and the
/// host's BN254 operations reject an off-curve point by failing the whole
/// call with an opaque host error. Checking at registration turns that into a
/// clean `VkInvalid` and keeps a corrupt key from ever being stored.
/// Callers must have already established the blob length (`UltraHonkVerifier::new`).
fn vk_points_on_curve(env: &Env, vk: &Bytes) -> bool {
    (0..VK_NUM_POINTS).all(|i| {
        let start = VK_HEADER_BYTES + i * VK_POINT_BYTES;
        let mut buf = [0u8; VK_POINT_BYTES as usize];
        vk.slice(start..start + VK_POINT_BYTES)
            .copy_into_slice(&mut buf);
        g1_point_valid(env, &Bn254G1Affine::from_array(env, &buf))
    })
}

/// True when `proof` has the canonical layout and every G1 commitment in it
/// is a valid BN254 point.
///
/// Proofs are attacker-controlled. The verifier crate decodes commitments
/// without validating them and the host's BN254 operations fail the whole
/// call on an off-curve point, so a malformed proof would surface as a host
/// error rather than the documented `false`. Rejecting here keeps
/// `verify_proof` total over arbitrary proof bytes.
fn proof_points_on_curve(env: &Env, proof: &Bytes) -> bool {
    let Ok(p) = load_proof(env, proof) else {
        return false;
    };
    let singles = [
        &p.w1,
        &p.w2,
        &p.w3,
        &p.w4,
        &p.lookup_read_counts,
        &p.lookup_read_tags,
        &p.lookup_inverses,
        &p.z_perm,
        &p.shplonk_q,
        &p.kzg_quotient,
    ];
    for g in singles.into_iter().chain(p.gemini_fold_comms.iter()) {
        if !g1_point_valid(env, &g.0) {
            return false;
        }
    }
    true
}

/// True when `public_inputs` is 32-byte aligned and within the maximum byte
/// ceiling (#1018).
fn public_inputs_len_within_bounds(public_inputs: &Bytes) -> bool {
    let len = public_inputs.len();
    len <= MAX_PUBLIC_INPUT_BYTES && len.is_multiple_of(PUBLIC_INPUT_FIELD_BYTES)
}

/// True when a 32-byte big-endian buffer encodes a canonical BN254 scalar
/// (`0 <= x < r`) (#1018).
fn scalar_bytes_canonical(bytes: &[u8; 32]) -> bool {
    bytes[..] < BN254_FR_MODULUS_BE[..]
}

/// True when `public_inputs` satisfies strict byte bounds, matches the exact
/// field count expected by the VK (excluding the 16 pairing-point fields
/// embedded in the proof), and every 32-byte element is strictly less than the
/// BN254 scalar field modulus `r` (#1018).
///
/// Running this check before `verifier.verify` prevents non-canonical scalar
/// aliasing, deserialization panics, and wasted BN254 arithmetic on malformed
/// inputs.
fn public_inputs_valid_for_vk(public_inputs: &Bytes, vk_public_inputs_size: u64) -> bool {
    if !public_inputs_len_within_bounds(public_inputs) {
        return false;
    }
    let Some(expected_fields) = vk_public_inputs_size.checked_sub(PAIRING_POINTS_SIZE as u64)
    else {
        return false;
    };
    let num_fields = public_inputs.len() / PUBLIC_INPUT_FIELD_BYTES;
    if u64::from(num_fields) != expected_fields {
        return false;
    }
    for i in 0..num_fields {
        let start = i * PUBLIC_INPUT_FIELD_BYTES;
        let mut buf = [0u8; PUBLIC_INPUT_FIELD_BYTES as usize];
        public_inputs
            .slice(start..start + PUBLIC_INPUT_FIELD_BYTES)
            .copy_into_slice(&mut buf);
        if !scalar_bytes_canonical(&buf) {
            return false;
        }
    }
    true
}

// ── Event types ──────────────────────────────────────────────────────────────
// Topics follow the convention: (contract, action, credential_type).
// `contract` is always `symbol_short!("cred_ver")` for CredentialVerifier events.

/// Payload emitted when a verification key is registered or replaced.
/// Topics: ("cred_ver", "vk_set", credential_type)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkSet {
    /// The admin address that performed the update.
    pub admin: Address,
    /// The VK version being registered.
    pub version: u32,
    /// Contract version at time of VK registration (for audit trail).
    pub contract_version: u32,
}

/// Payload emitted when an obsolete verification key is removed.
/// Topics: ("cred_ver", "vk_pruned", credential_type)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkPruned {
    pub admin: Address,
    pub version: u32,
    /// Contract version at time of VK pruning (for audit trail).
    pub contract_version: u32,
}

/// Payload emitted when the contract is upgraded (new WASM deployed).
/// Topics: ("cred_ver", "upgraded")
#[contracttype]
#[derive(Clone)]
pub struct EventContractUpgraded {
    pub admin: Address,
    pub upgraded_at: u64,
}

/// Individual proof representation for batch verification (#1015).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProofItem {
    pub credential_type: Symbol,
    pub proof: Bytes,
    pub public_inputs: Bytes,
    pub vk_version: Option<u32>,
}

// Verifier (root-admin) rotation phase events. Topics carry the rotation id so
// indexers can correlate the phases of a single rotation:
// ("cred_ver", phase, rotation_id). Emitted in addition to the legacy
// `adm_prop` / `adm_acc` events.

/// Phase 1: rotation proposed. Topics: ("cred_ver", "rot_prop", rotation_id)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVerifierRotationProposed {
    /// Current admin that authorized the proposal.
    pub proposer: Address,
    /// Candidate that would become admin.
    pub proposed_admin: Address,
    pub proposed_at: u64,
}

/// Phase 2: rotation approved by the incoming admin.
/// Topics: ("cred_ver", "rot_appr", rotation_id)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVerifierRotationApproved {
    /// The incoming admin that signed the acceptance.
    pub approver: Address,
    pub approved_at: u64,
}

/// Phase 3: rotation enacted. Topics: ("cred_ver", "rot_enac", rotation_id)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVerifierRotationEnacted {
    pub previous_admin: Address,
    pub new_admin: Address,
    pub enacted_at: u64,
}

/// Payload emitted when a verification key update proposal is submitted (#1011).
/// Topics: ("cred_ver", "vk_prop", credential_type)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkProposed {
    pub proposer: Address,
    pub version: u32,
    pub proposed_at: u64,
}

/// Payload emitted when a verification key update proposal receives an approval (#1011).
/// Topics: ("cred_ver", "vk_appr", credential_type)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkApproved {
    pub approver: Address,
    pub version: u32,
    pub approvals_count: u32,
    pub threshold: u32,
}

/// Payload emitted when a pending verification key update proposal is cancelled (#1011).
/// Topics: ("cred_ver", "vk_canc", credential_type)
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkCancelled {
    pub caller: Address,
    pub version: u32,
}

/// Payload emitted when the verification key timelock/multisig configuration is updated (#1011).
/// Topics: ("cred_ver", "tl_cfg")
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkTimelockConfigured {
    pub admin: Address,
    pub threshold: u32,
    pub delay_seconds: u64,
}

/// Multi-signature and timelock configuration for verification key updates (#1011).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VkTimelockConfig {
    pub signers: Vec<Address>,
    pub threshold: u32,
    pub delay_seconds: u64,
}

/// A pending verification key update proposal (#1011).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VkProposal {
    pub credential_type: Symbol,
    pub version: u32,
    pub vk: Bytes,
    pub proposed_by: Address,
    pub proposed_at: u64,
    pub approvals: Vec<Address>,
    pub approved_at: u64,
}

// ── Contract versioning ──────────────────────────────────────────────────────
// Semantic version: MAJOR.MINOR.PATCH
// Increment MAJOR on breaking changes (new entry points, changed ABI)
// Increment MINOR on additive changes (new events, new query endpoints)
// Increment PATCH on bug fixes with no ABI changes
//
// v1 public-surface freeze: the contract ABI, event topics and payloads,
// error codes, and version promises are frozen at 1.x. The canonical v1
// compatibility page maps each frozen surface to its source of truth.
// Any change touching the frozen surface requires sign-off from the
// contract, circuits, and SDK maintainers before merge, and must update
// the compatibility page in the same commit.
const CONTRACT_VERSION: u32 = 1_000_000; // 1.0.0 encoded as (major * 1000000) + (minor * 1000) + patch

// Persistent-entry lifetime management (~5s ledgers). VKs are long-lived.
const DAY_IN_LEDGERS: u32 = 17280;
const VK_BUMP_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const VK_TTL: u32 = 180 * DAY_IN_LEDGERS;
// ProofRegistry's bounded claim validity window, expressed in ledger seconds.
// This constant is the on-chain enforcement of the VK support-window policy:
// a VK version may not be pruned until at least this many seconds have elapsed
// since it was deprecated. Changing this value changes the policy — update
// SUPPORT_POLICY.md (section "VK Versions and the Pruning Rule") in the same
// commit. See: SUPPORT_POLICY.md
const MAX_PROOF_VALIDITY_SECONDS: u64 = 90 * 86_400;

#[contracttype]
#[derive(Clone)]
pub struct VkTimelockConfig {
    pub signers: Vec<Address>,
    pub threshold: u32,
    pub delay_seconds: u64,
}

#[contracttype]
#[derive(Clone)]
pub struct VkProposal {
    pub credential_type: Symbol,
    pub version: u32,
    pub vk: Bytes,
    pub proposed_by: Address,
    pub proposed_at: u64,
    pub approvals: Vec<Address>,
    pub approved_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkTimelockConfigured {
    pub admin: Address,
    pub threshold: u32,
    pub delay_seconds: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkProposed {
    pub proposer: Address,
    pub version: u32,
    pub proposed_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkApproved {
    pub approver: Address,
    pub version: u32,
    pub approvals_count: u32,
    pub threshold: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventVkCancelled {
    pub caller: Address,
    pub version: u32,
}

#[contracttype]
/// Enumerates the contract's stored keys or supported actions.
pub enum DataKey {
    Admin,
    /// Pending root-admin candidate set by `propose_admin` and consumed by
    /// `accept_admin` (#342).
    PendingAdmin,
    /// Monotonic counter of rotation proposals; the latest value is the id of
    /// the most recent proposal.
    RotationCounter,
    /// Id of the currently pending rotation, if any.
    PendingRotationId,
    /// RBAC: role name (Symbol) → current holder (Address).
    Roles,
    /// Verification key bytes, keyed by (credential-type symbol, version).
    Vk(Symbol, u32),
    /// Tracks the latest VK version registered for a credential type.
    LatestVersion(Symbol),
    /// Marks a specific (credential_type, version) as deprecated — no longer
    /// accepted for new submissions. Old proofs using this version remain
    /// readable (the VK is not deleted).
    DeprecatedVersion(Symbol, u32),
    /// Contract-controlled timestamp at which a version was deprecated.
    DeprecatedAt(Symbol, u32),
    /// Timestamp of the last upgrade (for audit trail).
    LastUpgradeTimestamp,
    /// Multisig configuration for verification key updates (#1011).
    VkTimelockConfig,
    /// Pending proposal for a (credential_type, version) VK update (#1011).
    VkProposal(Symbol, u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    /// Indicates that the corresponding contract operation cannot be completed.
    NotInitialized = 1,
    /// Indicates that the corresponding contract operation cannot be completed.
    VkNotSet = 2,
    /// Indicates that the corresponding contract operation cannot be completed.
    VkInvalid = 3,
    /// The requested VK version has been deprecated by the admin; new
    /// submissions against it are rejected.
    VersionDeprecated = 4,
    /// A VK is already registered at the requested (credential_type,
    /// version); VKs are immutable once set — register a new version instead.
    VkAlreadySet = 5,
    /// The version may still be referenced by a valid cached proof.
    VkStillReferenceable = 6,
    /// The caller is not the holder of the role required by this function.
    RoleNotHeld = 7,
    /// `revoke_role` named an address that is not the current holder of the role.
    RoleHolderMismatch = 8,
    /// `accept_admin` was called with no pending proposal (#342).
    NoPendingAdmin = 9,
    /// VK timelock/multisig is enforced; direct set_vk calls are rejected (#1011).
    TimelockEnforced = 10,
    /// Caller is not an authorized VK multisig signer (#1011).
    NotAuthorizedSigner = 11,
    /// Invalid multisig config (e.g. threshold = 0 or threshold > signers count) (#1011).
    InvalidMultisigConfig = 12,
    /// No proposal exists for the requested (credential_type, version) (#1011).
    ProposalNotFound = 13,
    /// Proposal has already been approved by this signer (#1011).
    AlreadyApproved = 14,
    /// Proposal has not reached the required multi-signature approval threshold (#1011).
    ThresholdNotMet = 15,
    /// Mandatory timelock delay has not yet elapsed (#1011).
    TimelockNotExpired = 16,
    /// Proposal already exists for this (credential_type, version) (#1011).
    ProposalAlreadyExists = 17,
}

#[contract]
pub struct CredentialVerifier;

#[contractimpl]
impl CredentialVerifier {
    /// Initializes the verifier and assigns the deploy-time administrator.
    ///
    /// The administrator is also seeded as the initial `admin` role holder.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `admin` — address that will control verifier administration.
    ///
    /// # Errors
    /// This constructor writes the initial administrator and role state.
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        // Seed the admin role with the deployer so the contract works out of the
        // box; further roles can be delegated via `grant_role`.
        let mut roles: Map<Symbol, Address> = Map::new(&env);
        roles.set(symbol_short!("admin"), admin);
        env.storage().instance().set(&DataKey::Roles, &roles);
    }

    /// Returns the contract version as an encoded u32.
    /// Encoding: (major * 1000000) + (minor * 1000) + patch
    /// Example: 1.2.3 -> 1002003
    pub fn version(env: Env) -> u32 {
        let _ = env; // Silence unused warning
        CONTRACT_VERSION
    }

    /// Register the verification key for a credential circuit. Admin-role only.
    /// A version's VK is immutable once set — re-registering an existing
    /// (credential_type, version) panics with `VkAlreadySet`; register a new
    /// (higher) version to upgrade. The VK is validated by parsing it before
    /// storage, rejecting malformed keys at set time.
    // NOTE: We suppress the deprecation warning for `env.events().publish` here.
    // The idiomatic Soroban v26 replacement is `#[contractevent]`; we use
    // value-based publish to stay consistent with the rest of the codebase.
    #[allow(deprecated)]
    /// Registers an immutable verification key for a credential type and version.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `credential_type` — credential family the key verifies.
    /// * `version` — positive version identifier for the verification key.
    /// * `vk` — serialized UltraHonk verification-key bytes.
    ///
    /// # Errors
    /// Panics if the caller lacks the admin role, timelock governance is enabled,
    /// the key is empty/invalid, or the `(credential_type, version)` already exists.
    pub fn set_vk(env: Env, credential_type: Symbol, version: u32, vk: Bytes) {
        let admin = Self::require_role(&env, &symbol_short!("admin"));
        if env.storage().instance().has(&DataKey::VkTimelockConfig) {
            panic_with_error!(&env, Error::TimelockEnforced);
        }
        // Version 0 is reserved — it is the ProofRecord sentinel meaning
        // "no version" (see ProofRegistry), and no VK may be registered at 0.
        if version == 0 {
            panic_with_error!(&env, Error::VkInvalid);
        }
        let key = DataKey::Vk(credential_type.clone(), version);
        // A version's VK is immutable once registered: proofs are verified
        // and cached against it, so silently replacing the bytes would
        // invalidate every existing proof. Register a new (higher) version
        // to upgrade the circuit.
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, Error::VkAlreadySet);
        }
        // A deprecated (including previously pruned) version can never be
        // resurrected. Register a new version instead.
        if env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::DeprecatedVersion(
                credential_type.clone(),
                version,
            ))
            .unwrap_or(false)
        {
            panic_with_error!(&env, Error::VersionDeprecated);
        }
        if UltraHonkVerifier::new(&env, &vk).is_err() || !vk_points_on_curve(&env, &vk) {
            panic_with_error!(&env, Error::VkInvalid);
        }
        env.storage().persistent().set(&key, &vk);
        env.storage()
            .persistent()
            .extend_ttl(&key, VK_BUMP_THRESHOLD, VK_TTL);

        // Auto-advance the latest-version pointer for this credential type so
        // `verify_proof(None)` resolves to the newest registered VK. Re-setting
        // an older version (out-of-order admin call) never moves it backwards.
        let latest_key = DataKey::LatestVersion(credential_type.clone());
        let current = env
            .storage()
            .persistent()
            .get::<_, u32>(&latest_key)
            .unwrap_or(0);
        if version > current {
            env.storage().persistent().set(&latest_key, &version);
        }
        // Always refresh the latest pointer's TTL on any successful
        // registration — not only when the version advances — so that
        // `verify_proof(..., None)`, the default path for new submissions,
        // can never lapse into `VkNotSet` after 180 days without a new
        // circuit version.
        env.storage()
            .persistent()
            .extend_ttl(&latest_key, VK_BUMP_THRESHOLD, VK_TTL);

        // Emit: topics = ("cred_ver", "vk_set", credential_type)
        //       data   = EventVkSet { admin, version, contract_version }
        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("vk_set"),
                credential_type,
            ),
            EventVkSet {
                admin,
                version,
                contract_version: CONTRACT_VERSION,
            },
        );
    }

    /// Admin-role only. Marks a specific `(credential_type, version)` VK as
    /// deprecated. New submissions against a deprecated version are rejected
    /// by `verify_proof` (panics with `VersionDeprecated`), but the VK is not
    /// deleted, so existing cached proofs that were verified against that
    /// version remain readable in ProofRegistry.
    pub fn deprecate_version(env: Env, credential_type: Symbol, version: u32) {
        Self::require_role(&env, &symbol_short!("admin"));

        // Only versions that actually have a registered VK can be deprecated.
        env.storage()
            .persistent()
            .get::<_, Bytes>(&DataKey::Vk(credential_type.clone(), version))
            .unwrap_or_else(|| panic_with_error!(&env, Error::VkNotSet));

        let dep_key = DataKey::DeprecatedVersion(credential_type.clone(), version);
        let already_deprecated = env
            .storage()
            .persistent()
            .get::<_, bool>(&dep_key)
            .unwrap_or(false);
        env.storage().persistent().set(&dep_key, &true);
        let at_key = DataKey::DeprecatedAt(credential_type, version);
        if !already_deprecated {
            env.storage()
                .persistent()
                .set(&at_key, &env.ledger().timestamp());
        }
        env.storage()
            .persistent()
            .extend_ttl(&dep_key, VK_BUMP_THRESHOLD, VK_TTL);
        env.storage()
            .persistent()
            .extend_ttl(&at_key, VK_BUMP_THRESHOLD, VK_TTL);
    }

    /// Admin-only. Permanently removes the VK bytes for a deprecated version.
    /// The safety delay starts when deprecation occurred, not when pruning is
    /// requested. The deprecation marker is retained, preventing reuse.
    ///
    /// The minimum delay before pruning is `MAX_PROOF_VALIDITY_SECONDS`
    /// (currently 90 days), which is the on-chain enforcement of the VK
    /// support window defined in SUPPORT_POLICY.md. `prune_version` will
    /// revert with `VkStillReferenceable` until that delay has elapsed.
    #[allow(deprecated)]
    /// Removes a deprecated verification key after its proof-reference window has elapsed.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `credential_type` — credential family associated with the key.
    /// * `version` — deprecated version to remove.
    ///
    /// # Errors
    /// Panics if the caller is not the root admin, the key is absent, the version
    /// is not deprecated, or the maximum proof-validity window has not elapsed.
    pub fn prune_version(env: Env, credential_type: Symbol, version: u32) {
        let admin = Self::require_admin(&env);
        let vk_key = DataKey::Vk(credential_type.clone(), version);
        if !env.storage().persistent().has(&vk_key) {
            panic_with_error!(&env, Error::VkNotSet);
        }
        if !env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::DeprecatedVersion(
                credential_type.clone(),
                version,
            ))
            .unwrap_or(false)
        {
            panic_with_error!(&env, Error::VersionDeprecated);
        }
        let deprecated_at = env
            .storage()
            .persistent()
            .get::<_, u64>(&DataKey::DeprecatedAt(credential_type.clone(), version))
            .unwrap_or_else(|| panic_with_error!(&env, Error::VkStillReferenceable));
        if env.ledger().timestamp() < deprecated_at.saturating_add(MAX_PROOF_VALIDITY_SECONDS) {
            panic_with_error!(&env, Error::VkStillReferenceable);
        }

        env.storage().persistent().remove(&vk_key);
        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("vk_pruned"),
                credential_type,
            ),
            EventVkPruned {
                admin,
                version,
                contract_version: CONTRACT_VERSION,
            },
        );
    }

    /// Admin-role only. Refreshes the TTL of the `LatestVersion` pointer AND the VK
    /// blob it resolves to, so that `verify_proof(..., None)` — the default
    /// submission path — keeps working in long-lived deployments that register
    /// no new circuit versions. Panics with `VkNotSet` if no VK has been
    /// registered for the credential type yet.
    ///
    /// The pointer alone is not enough: if the VK blob at
    /// `Vk(credential_type, version)` expires, `verify_proof` panics with
    /// `VkNotSet` at the blob lookup even though the pointer is still alive.
    /// And because `set_vk` rejects re-registration of an existing version
    /// (`VkAlreadySet`), this refresh is the only way to extend VK blob TTLs
    /// after deployment.
    pub fn refresh_latest_version_ttl(env: Env, credential_type: Symbol) {
        Self::require_role(&env, &symbol_short!("admin"));
        let latest_key = DataKey::LatestVersion(credential_type.clone());
        let version = env
            .storage()
            .persistent()
            .get::<_, u32>(&latest_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::VkNotSet));
        env.storage()
            .persistent()
            .extend_ttl(&latest_key, VK_BUMP_THRESHOLD, VK_TTL);

        // Refresh the VK blob the pointer resolves to as well, so it never
        // expires underneath a live pointer (see doc comment above).
        let vk_key = DataKey::Vk(credential_type, version);
        env.storage()
            .persistent()
            .extend_ttl(&vk_key, VK_BUMP_THRESHOLD, VK_TTL);
    }

    /// Returns the highest VK version registered for `credential_type`, or
    /// panics with `VkNotSet` if no VK has been registered for the type yet.
    pub fn get_latest_version(env: Env, credential_type: Symbol) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::LatestVersion(credential_type))
            .unwrap_or_else(|| panic_with_error!(&env, Error::VkNotSet))
    }

    /// Verify an UltraHonk proof for any registered credential type. Looks up
    /// the VK by `(credential_type, vk_version)`. Pass `vk_version = None` to
    /// use the latest registered version automatically.
    ///
    /// Returns `true` iff the proof is valid. Returns `false` for malformed
    /// inputs or invalid proofs; panics with `VkNotSet` if no VK has been
    /// registered for this type/version, or with `VersionDeprecated` if the
    /// requested version has been deprecated.
    pub fn verify_proof(
        env: Env,
        credential_type: Symbol,
        proof: Bytes,
        public_inputs: Bytes,
        vk_version: Option<u32>,
    ) -> bool {
        // Proofs are fixed-length and public inputs must be 32-byte aligned and
        // within the configured byte ceiling; reject early before touching the
        // verifier (#1018).
        if proof.len() as usize != PROOF_BYTES || !public_inputs_len_within_bounds(&public_inputs) {
            return false;
        }

        // Version 0 is reserved — it is the ProofRecord sentinel meaning
        // "no version", and no VK may be registered at version 0.
        // Reject an explicit `Some(0)` so callers don't silently hit latest.
        let version = match vk_version {
            Some(0) => panic_with_error!(&env, Error::VkNotSet),
            Some(v) => v,
            None => env
                .storage()
                .persistent()
                .get(&DataKey::LatestVersion(credential_type.clone()))
                .unwrap_or_else(|| panic_with_error!(&env, Error::VkNotSet)),
        };

        // Reject submissions against a deprecated VK version.
        let dep_key = DataKey::DeprecatedVersion(credential_type.clone(), version);
        if env
            .storage()
            .persistent()
            .get::<_, bool>(&dep_key)
            .unwrap_or(false)
        {
            panic_with_error!(&env, Error::VersionDeprecated);
        }

        let vk_key = DataKey::Vk(credential_type.clone(), version);
        let vk: Bytes = env
            .storage()
            .persistent()
            .get(&vk_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::VkNotSet));

        // Automatic rent management: every verification of an active schema
        // extends the VK blob and the latest-version pointer, so actively
        // used credential types never expire. extend_ttl is a no-op until
        // the TTL falls below VK_BUMP_THRESHOLD.
        env.storage()
            .persistent()
            .extend_ttl(&vk_key, VK_BUMP_THRESHOLD, VK_TTL);
        let latest_key = DataKey::LatestVersion(credential_type);
        if env.storage().persistent().has(&latest_key) {
            env.storage()
                .persistent()
                .extend_ttl(&latest_key, VK_BUMP_THRESHOLD, VK_TTL);
        }

        match UltraHonkVerifier::new(&env, &vk) {
            Ok(verifier) => {
                public_inputs_valid_for_vk(&public_inputs, verifier.get_vk().public_inputs_size)
                    && proof_points_on_curve(&env, &proof)
                    && verifier.verify(&env, &proof, &public_inputs).is_ok()
            }
            Err(_) => false,
        }
    }

    /// Assign `address` as the holder of `role`, replacing any previous holder.
    /// Root-admin only. Use this to delegate or rotate a role's key — e.g. hand
    /// the `admin` role to an operations key, or prepare an `upgrader` /
    /// `pauser` key before such functionality is enabled.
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

    /// Returns the root admin address.
    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized))
    }

    /// Propose a new root admin. Root-admin only. Overwrites any existing
    /// pending proposal. Emits `("cred_ver", "adm_prop")` with the proposed
    /// address as the payload (#342).
    #[allow(deprecated)]
    /// Proposes a new root administrator. Only the current root admin may call this.
    /// A later call replaces the existing proposal; the candidate must call
    /// [`CredentialVerifier::accept_admin`] to complete the transfer.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `new_admin` — address proposed as the next root administrator.
    ///
    /// # Errors
    /// Panics if the caller is not the current root admin.
    pub fn propose_admin(env: Env, new_admin: Address) {
        let proposer = Self::require_admin(&env);
        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);

        let rotation_id: u64 = env
            .storage()
            .instance()
            .get::<_, u64>(&DataKey::RotationCounter)
            .unwrap_or(0)
            + 1;
        env.storage()
            .instance()
            .set(&DataKey::RotationCounter, &rotation_id);
        env.storage()
            .instance()
            .set(&DataKey::PendingRotationId, &rotation_id);

        env.events().publish(
            (symbol_short!("cred_ver"), symbol_short!("adm_prop")),
            new_admin.clone(),
        );
        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("rot_prop"),
                rotation_id,
            ),
            EventVerifierRotationProposed {
                proposer,
                proposed_admin: new_admin,
                proposed_at: env.ledger().timestamp(),
            },
        );
    }

    /// Accept the pending root-admin role. Callable only by the address named
    /// in the most recent `propose_admin`. On success the accepted address
    /// becomes the new `DataKey::Admin` AND inherits every role the outgoing
    /// admin held — a wholesale governance transfer, so the outgoing root
    /// loses all privileged access exactly as it did before roles existed.
    /// Fine-grained delegation afterwards uses `grant_role` / `revoke_role`.
    /// Emits `("cred_ver", "adm_acc")` with the new admin as the payload (#342).
    #[allow(deprecated)]
    /// Accepts the pending root-admin proposal.
    ///
    /// Only the proposed address can authorize this call. On success, the new
    /// administrator inherits the outgoing administrator's roles and the pending
    /// proposal is cleared.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    ///
    /// # Errors
    /// Panics if there is no pending proposal or the proposed address did not authenticate.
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
        // admin held, so VK management power moves with the admin key.
        let mut roles: Map<Symbol, Address> = Self::roles(&env);
        for (role, holder) in roles.iter() {
            if holder == old_admin {
                roles.set(role, pending.clone());
            }
        }
        env.storage().instance().set(&DataKey::Roles, &roles);
        env.storage().instance().set(&DataKey::Admin, &pending);
        env.storage().instance().remove(&DataKey::PendingAdmin);

        let rotation_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::PendingRotationId)
            .unwrap_or(0);
        env.storage().instance().remove(&DataKey::PendingRotationId);
        let now = env.ledger().timestamp();

        env.events().publish(
            (symbol_short!("cred_ver"), symbol_short!("adm_acc")),
            pending.clone(),
        );
        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("rot_appr"),
                rotation_id,
            ),
            EventVerifierRotationApproved {
                approver: pending.clone(),
                approved_at: now,
            },
        );
        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("rot_enac"),
                rotation_id,
            ),
            EventVerifierRotationEnacted {
                previous_admin: old_admin,
                new_admin: pending,
                enacted_at: now,
            },
        );
    }

    /// Cancel a pending admin proposal. Root-admin only. Emits
    /// `("cred_ver", "adm_canc")` with an empty payload (#342).
    #[allow(deprecated)]
    /// Cancels the pending root-admin proposal without changing the administrator.
    /// Only the current root admin may call this method.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    ///
    /// # Errors
    /// Panics if the caller is not the current root admin.
    pub fn cancel_admin_proposal(env: Env) {
        Self::require_admin(&env);
        env.storage().instance().remove(&DataKey::PendingAdmin);
        env.storage().instance().remove(&DataKey::PendingRotationId);

        env.events()
            .publish((symbol_short!("cred_ver"), symbol_short!("adm_canc")), ());
    }

    /// Read the current pending admin proposal, if any (#342).
    pub fn pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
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
    /// management functions (`grant_role` / `revoke_role`), which stay on the
    /// bootstrap trust anchor rather than a delegatable role.
    fn require_admin(env: &Env) -> Address {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized));
        admin.require_auth();
        admin
    }

    /// Configure the multi-signature and timelock requirements for verification key updates (#1011).
    /// Root-admin only.
    ///
    /// - `signers`: Authorized addresses eligible to propose, approve, and cancel VK updates.
    /// - `threshold`: Minimum number of unique signer approvals required before a proposal can be executed.
    /// - `delay_seconds`: Mandatory delay (in seconds) between reaching the threshold and executing the update.
    #[allow(deprecated)]
    /// Configures signer-threshold and delay requirements for future VK updates.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `signers` — unique addresses authorized to propose, approve, or cancel updates.
    /// * `threshold` — minimum number of distinct approvals required for execution.
    /// * `delay_seconds` — mandatory wait after the threshold is reached.
    ///
    /// # Errors
    /// Panics if the caller is not the root admin or the signer/threshold configuration is invalid.
    pub fn configure_vk_timelock(
        env: Env,
        signers: Vec<Address>,
        threshold: u32,
        delay_seconds: u64,
    ) {
        let admin = Self::require_admin(&env);

        if threshold == 0 || signers.len() < threshold {
            panic_with_error!(&env, Error::InvalidMultisigConfig);
        }

        // Validate uniqueness of signers
        for i in 0..signers.len() {
            let s1 = signers.get(i).unwrap();
            for j in (i + 1)..signers.len() {
                let s2 = signers.get(j).unwrap();
                if s1 == s2 {
                    panic_with_error!(&env, Error::InvalidMultisigConfig);
                }
            }
        }

        let config = VkTimelockConfig {
            signers,
            threshold,
            delay_seconds,
        };

        env.storage()
            .instance()
            .set(&DataKey::VkTimelockConfig, &config);

        env.events().publish(
            (symbol_short!("cred_ver"), symbol_short!("tl_cfg")),
            EventVkTimelockConfigured {
                admin,
                threshold,
                delay_seconds,
            },
        );
    }

    /// Read the current VK timelock/multisig configuration, if configured (#1011).
    pub fn get_vk_timelock_config(env: Env) -> Option<VkTimelockConfig> {
        env.storage().instance().get(&DataKey::VkTimelockConfig)
    }

    /// Propose a new or updated verification key under multi-signature and timelock governance (#1011).
    /// Callable by an authorized signer or root admin.
    /// The proposer's signature automatically counts as the first approval.
    #[allow(deprecated)]
    /// Creates a verification-key update proposal under the configured multisig and timelock.
    /// The proposer's approval is counted automatically.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `proposer` — address submitting the proposal; must be an authorized signer.
    /// * `credential_type` — credential family whose verification key will change.
    /// * `version` — version identifier for the proposed key.
    /// * `vk` — serialized verification-key bytes.
    ///
    /// # Errors
    /// Panics if the signer is unauthorized, a proposal already exists, or the key/configuration is invalid.
    pub fn propose_vk_update(
        env: Env,
        proposer: Address,
        credential_type: Symbol,
        version: u32,
        vk: Bytes,
    ) {
        proposer.require_auth();

        if version == 0 {
            panic_with_error!(&env, Error::VkInvalid);
        }

        let config: VkTimelockConfig = env
            .storage()
            .instance()
            .get(&DataKey::VkTimelockConfig)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized));

        Self::verify_authorized_signer_or_admin(&env, &config, &proposer);

        let vk_key = DataKey::Vk(credential_type.clone(), version);
        if env.storage().persistent().has(&vk_key) {
            panic_with_error!(&env, Error::VkAlreadySet);
        }

        if env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::DeprecatedVersion(
                credential_type.clone(),
                version,
            ))
            .unwrap_or(false)
        {
            panic_with_error!(&env, Error::VersionDeprecated);
        }

        let prop_key = DataKey::VkProposal(credential_type.clone(), version);
        if env.storage().persistent().has(&prop_key) {
            panic_with_error!(&env, Error::ProposalAlreadyExists);
        }

        // Same screening as `set_vk`: a key that reaches storage through the
        // timelock path must not be able to trap the host later (#1020).
        if UltraHonkVerifier::new(&env, &vk).is_err() || !vk_points_on_curve(&env, &vk) {
            panic_with_error!(&env, Error::VkInvalid);
        }

        let now = env.ledger().timestamp();
        let mut approvals: Vec<Address> = Vec::new(&env);
        approvals.push_back(proposer.clone());

        let approved_at = if approvals.len() >= config.threshold {
            now
        } else {
            0
        };

        let proposal = VkProposal {
            credential_type: credential_type.clone(),
            version,
            vk,
            proposed_by: proposer.clone(),
            proposed_at: now,
            approvals,
            approved_at,
        };

        env.storage().persistent().set(&prop_key, &proposal);
        env.storage()
            .persistent()
            .extend_ttl(&prop_key, VK_BUMP_THRESHOLD, VK_TTL);

        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("vk_prop"),
                credential_type,
            ),
            EventVkProposed {
                proposer,
                version,
                proposed_at: now,
            },
        );
    }

    /// Approve an existing VK update proposal (#1011).
    /// Callable by an authorized signer who has not yet approved.
    /// Records an approval for an existing verification-key proposal.
    /// Each authorized signer may approve a proposal only once.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `approver` — signer whose authorization is being recorded.
    /// * `credential_type` — credential family associated with the proposal.
    /// * `version` — proposed key version.
    ///
    /// # Errors
    /// Panics if the signer is unauthorized, the proposal is absent, or the signer already approved it.
    #[allow(deprecated)]
    pub fn approve_vk_update(env: Env, approver: Address, credential_type: Symbol, version: u32) {
        approver.require_auth();

        let config: VkTimelockConfig = env
            .storage()
            .instance()
            .get(&DataKey::VkTimelockConfig)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized));

        Self::verify_authorized_signer(&env, &config, &approver);

        let prop_key = DataKey::VkProposal(credential_type.clone(), version);
        let mut proposal: VkProposal = env
            .storage()
            .persistent()
            .get(&prop_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::ProposalNotFound));

        // Reject duplicate approval from the same signer
        for i in 0..proposal.approvals.len() {
            if proposal.approvals.get(i).unwrap() == approver {
                panic_with_error!(&env, Error::AlreadyApproved);
            }
        }

        proposal.approvals.push_back(approver.clone());

        let now = env.ledger().timestamp();
        if proposal.approved_at == 0 && proposal.approvals.len() >= config.threshold {
            proposal.approved_at = now;
        }

        env.storage().persistent().set(&prop_key, &proposal);
        env.storage()
            .persistent()
            .extend_ttl(&prop_key, VK_BUMP_THRESHOLD, VK_TTL);

        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("vk_appr"),
                credential_type,
            ),
            EventVkApproved {
                approver,
                version,
                approvals_count: proposal.approvals.len(),
                threshold: config.threshold,
            },
        );
    }

    /// Cancel an active VK update proposal (#1011).
    /// Callable by an authorized signer or root admin.
    /// Cancels an active verification-key proposal before it is executed.
    /// An authorized signer or the root admin may cancel it.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `caller` — address requesting cancellation.
    /// * `credential_type` — credential family associated with the proposal.
    /// * `version` — proposed key version.
    ///
    /// # Errors
    /// Panics if the caller is unauthorized or no matching proposal exists.
    #[allow(deprecated)]
    pub fn cancel_vk_proposal(env: Env, caller: Address, credential_type: Symbol, version: u32) {
        caller.require_auth();

        let config: VkTimelockConfig = env
            .storage()
            .instance()
            .get(&DataKey::VkTimelockConfig)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized));

        Self::verify_authorized_signer_or_admin(&env, &config, &caller);

        let prop_key = DataKey::VkProposal(credential_type.clone(), version);
        if !env.storage().persistent().has(&prop_key) {
            panic_with_error!(&env, Error::ProposalNotFound);
        }

        env.storage().persistent().remove(&prop_key);

        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("vk_canc"),
                credential_type,
            ),
            EventVkCancelled { caller, version },
        );
    }

    /// Execute an approved VK update whose timelock delay has expired (#1011).
    /// Requires that the approval threshold was reached and the mandatory delay has passed.
    #[allow(deprecated)]
    /// Executes an approved verification-key proposal after its timelock expires.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `credential_type` — credential family associated with the proposal.
    /// * `version` — proposed key version.
    ///
    /// # Errors
    /// Panics if the proposal is absent, its approval threshold is unmet, or its delay has not elapsed.
    pub fn execute_vk_update(env: Env, credential_type: Symbol, version: u32) {
        let config: VkTimelockConfig = env
            .storage()
            .instance()
            .get(&DataKey::VkTimelockConfig)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized));

        let prop_key = DataKey::VkProposal(credential_type.clone(), version);
        let proposal: VkProposal = env
            .storage()
            .persistent()
            .get(&prop_key)
            .unwrap_or_else(|| panic_with_error!(&env, Error::ProposalNotFound));

        if proposal.approvals.len() < config.threshold {
            panic_with_error!(&env, Error::ThresholdNotMet);
        }

        if proposal.approved_at == 0 {
            panic_with_error!(&env, Error::ThresholdNotMet);
        }

        let now = env.ledger().timestamp();
        if now < proposal.approved_at.saturating_add(config.delay_seconds) {
            panic_with_error!(&env, Error::TimelockNotExpired);
        }

        let key = DataKey::Vk(credential_type.clone(), version);
        if env.storage().persistent().has(&key) {
            panic_with_error!(&env, Error::VkAlreadySet);
        }

        env.storage().persistent().set(&key, &proposal.vk);
        env.storage()
            .persistent()
            .extend_ttl(&key, VK_BUMP_THRESHOLD, VK_TTL);

        let latest_key = DataKey::LatestVersion(credential_type.clone());
        let current = env
            .storage()
            .persistent()
            .get::<_, u32>(&latest_key)
            .unwrap_or(0);
        if version > current {
            env.storage().persistent().set(&latest_key, &version);
        }
        env.storage()
            .persistent()
            .extend_ttl(&latest_key, VK_BUMP_THRESHOLD, VK_TTL);

        // Remove the executed proposal
        env.storage().persistent().remove(&prop_key);

        env.events().publish(
            (
                symbol_short!("cred_ver"),
                symbol_short!("vk_set"),
                credential_type,
            ),
            EventVkSet {
                admin: proposal.proposed_by,
                version,
                contract_version: CONTRACT_VERSION,
            },
        );
    }

    /// Read a pending VK proposal, if any (#1011).
    pub fn get_vk_proposal(env: Env, credential_type: Symbol, version: u32) -> Option<VkProposal> {
        env.storage()
            .persistent()
            .get(&DataKey::VkProposal(credential_type, version))
    }

    fn verify_authorized_signer(env: &Env, config: &VkTimelockConfig, address: &Address) {
        let mut authorized = false;
        for i in 0..config.signers.len() {
            if config.signers.get(i).unwrap() == *address {
                authorized = true;
                break;
            }
        }
        if !authorized {
            panic_with_error!(env, Error::NotAuthorizedSigner);
        }
    }

    fn verify_authorized_signer_or_admin(env: &Env, config: &VkTimelockConfig, address: &Address) {
        let root_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(env, Error::NotInitialized));

        if *address == root_admin {
            return;
        }

        Self::verify_authorized_signer(env, config, address);
    }

    /// Admin-only: upgrade contract to new WASM, emitting an upgrade event.
    #[allow(deprecated)]
    /// Upgrades the deployed contract WASM and records the upgrade timestamp.
    /// Only the root administrator may invoke this operation.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    /// * `new_wasm_hash` — 32-byte hash of the replacement contract WASM.
    ///
    /// # Errors
    /// Panics if the caller is not the root administrator or the deployment fails.
    pub fn upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let admin = Self::require_admin(&env);

        // Emit upgrade event before executing the upgrade
        env.events().publish(
            (symbol_short!("cred_ver"), symbol_short!("upgraded")),
            EventContractUpgraded {
                admin,
                upgraded_at: env.ledger().timestamp(),
            },
        );

        // Record upgrade timestamp for audit trail
        env.storage()
            .instance()
            .set(&DataKey::LastUpgradeTimestamp, &env.ledger().timestamp());

        env.deployer().update_current_contract_wasm(new_wasm_hash);
    }

    /// Returns the timestamp of the last upgrade, or 0 if none has occurred.
    pub fn last_upgrade_timestamp(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::LastUpgradeTimestamp)
            .unwrap_or(0)
    }

    /// Batch-verify multiple credential proofs in a single atomic transaction (#1015).
    /// Executes validation while isolating individual proof failure status.
    pub fn batch_verify(env: Env, items: soroban_sdk::Vec<ProofItem>) -> soroban_sdk::Vec<bool> {
        let mut results = soroban_sdk::Vec::new(&env);
        for item in items.iter() {
            let res = Self::verify_proof(
                env.clone(),
                item.credential_type,
                item.proof,
                item.public_inputs,
                item.vk_version,
            );
            results.push_back(res);
        }
        results
    }

    /// Returns the active storage schema version (#1016).
    pub fn storage_schema_version(env: Env) -> u32 {
        env.storage()
            .persistent()
            .get(&symbol_short!("schema_v"))
            .unwrap_or(1)
    }

    /// Migration guard for upgrading storage to state schema v2 (#1016).
    /// Advances the persisted storage schema to version 2 when migration is required.
    /// Returns the current schema version without changing state when already migrated.
    ///
    /// # Arguments
    /// * `env` — Soroban execution environment.
    ///
    /// # Returns
    /// The resulting storage schema version.
    ///
    /// # Errors
    /// Panics if the caller does not hold the admin role.
    pub fn migrate_storage_v2(env: Env) -> u32 {
        Self::require_role(&env, &symbol_short!("admin"));
        let current = Self::storage_schema_version(env.clone());
        if current >= 2 {
            return current;
        }
        env.storage()
            .persistent()
            .set(&symbol_short!("schema_v"), &2u32);
        2
    }
}

#[cfg(test)]
mod test;

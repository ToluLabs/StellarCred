//! Domain-separated storage key hierarchy for nested credential registries (#1022).
//!
//! Nested storage keys derived from raw strings or integer IDs risk accidental
//! collisions across logical domains (for example, schemas vs. revocations vs.
//! verifiers vs. billing). This module establishes:
//!
//! 1. Explicit 4-byte ASCII+version domain prefixes (`PREFIX_*`) so every
//!    logical domain carries a distinct byte tag.
//! 2. A typed [`StorageDomain`] enum and hierarchical [`DomainKey`] enum
//!    separating schema, revocation, verifier, and billing sub-trees.
//! 3. [`derive_namespaced_key`], which length-prefixes both `namespace` and
//!    `raw_id` alongside the domain prefix and domain discriminant before
//!    hashing with SHA-256 — cryptographically eliminating both cross-domain
//!    and delimiter-concatenation collisions (e.g. `("ab", "c")` vs `("a", "bc")`).

use soroban_sdk::{contracttype, Address, Bytes, BytesN, Env, Symbol};

/// Explicit 4-byte domain prefix tags (3-byte domain ASCII + 1-byte version).
pub const PREFIX_GOVERNANCE: [u8; 4] = *b"GOV\x01";
pub const PREFIX_SCHEMA: [u8; 4] = *b"SCH\x01";
pub const PREFIX_REVOCATION: [u8; 4] = *b"REV\x01";
pub const PREFIX_VERIFIER: [u8; 4] = *b"VER\x01";
pub const PREFIX_PROOF: [u8; 4] = *b"PRF\x01";
pub const PREFIX_DELEGATION: [u8; 4] = *b"DLG\x01";
pub const PREFIX_NULLIFIER: [u8; 4] = *b"NUL\x01";
pub const PREFIX_BILLING: [u8; 4] = *b"FEE\x01";

/// Logical storage domains enforced across credential registries.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum StorageDomain {
    Governance = 1,
    Schema = 2,
    Revocation = 3,
    Verifier = 4,
    Proof = 5,
    Delegation = 6,
    Nullifier = 7,
    Billing = 8,
}

impl StorageDomain {
    /// Returns the explicit 4-byte prefix tag for this logical domain.
    pub const fn prefix_bytes(self) -> [u8; 4] {
        match self {
            StorageDomain::Governance => PREFIX_GOVERNANCE,
            StorageDomain::Schema => PREFIX_SCHEMA,
            StorageDomain::Revocation => PREFIX_REVOCATION,
            StorageDomain::Verifier => PREFIX_VERIFIER,
            StorageDomain::Proof => PREFIX_PROOF,
            StorageDomain::Delegation => PREFIX_DELEGATION,
            StorageDomain::Nullifier => PREFIX_NULLIFIER,
            StorageDomain::Billing => PREFIX_BILLING,
        }
    }

    /// Returns the explicit 4-byte prefix tag as a Soroban `BytesN<4>`.
    pub fn prefix(self, env: &Env) -> BytesN<4> {
        BytesN::from_array(env, &self.prefix_bytes())
    }
}

/// Cryptographically domain-separated key for nested or dynamic registry lookups.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NamespacedKey {
    /// Logical domain tag (e.g. Schema, Revocation, Verifier).
    pub domain: StorageDomain,
    /// Explicit 4-byte prefix tag matching `domain.prefix_bytes()`.
    pub prefix: BytesN<4>,
    /// Length-prefixed SHA-256 digest of `(prefix || domain || namespace || raw_id)`.
    pub digest: BytesN<32>,
}

/// Sub-keys under the `Schema` storage domain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SchemaKey {
    Version(Symbol),
    Definition(BytesN<32>),
}

/// Sub-keys under the `Revocation` storage domain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RevocationKey {
    HolderClaim(Address, Symbol),
    RegistryEpoch(BytesN<32>, u64),
}

/// Sub-keys under the `Verifier` storage domain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum VerifierKey {
    ContractAddress,
    CredentialRoute(Symbol, u32),
}

/// Sub-keys under the `Billing` storage domain (fee tiering & rebates, #1021).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BillingKey {
    /// Global fee tier schedule and epoch window configuration.
    FeeConfig,
    /// Per-partner cumulative verification volume in the active epoch.
    PartnerVolume(Address),
    /// Claimable rebate balance for `(partner, epoch)`.
    PartnerRebate(Address, u64),
}

/// Domain-separated hierarchical storage key enum.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DomainKey {
    Schema(SchemaKey),
    Revocation(RevocationKey),
    Verifier(VerifierKey),
    Billing(BillingKey),
    Namespaced(NamespacedKey),
}

impl DomainKey {
    /// Returns the logical [`StorageDomain`] owning this key.
    pub fn domain(&self) -> StorageDomain {
        match self {
            DomainKey::Schema(_) => StorageDomain::Schema,
            DomainKey::Revocation(_) => StorageDomain::Revocation,
            DomainKey::Verifier(_) => StorageDomain::Verifier,
            DomainKey::Billing(_) => StorageDomain::Billing,
            DomainKey::Namespaced(nk) => nk.domain,
        }
    }

    /// Returns the explicit 4-byte domain prefix for this key.
    pub fn prefix_bytes(&self) -> [u8; 4] {
        self.domain().prefix_bytes()
    }
}

/// Derives a collision-resistant [`NamespacedKey`] for nested registry storage.
///
/// Preimage layout:
/// `prefix (4B) || (domain as u32 BE, 4B) || len(namespace) (4B BE) || namespace || len(raw_id) (4B BE) || raw_id`
///
/// Length-prefixing both variable-length fields eliminates delimiter ambiguity
/// (e.g. `("ab", "c")` vs `("a", "bc")`), while the explicit prefix and domain
/// discriminant isolate identical identifiers across different domains (e.g.
/// schemas vs. revocations vs. verifiers).
pub fn derive_namespaced_key(
    env: &Env,
    domain: StorageDomain,
    namespace: &Bytes,
    raw_id: &Bytes,
) -> NamespacedKey {
    let prefix_arr = domain.prefix_bytes();
    let domain_be = (domain as u32).to_be_bytes();
    let ns_len_be = namespace.len().to_be_bytes();
    let id_len_be = raw_id.len().to_be_bytes();

    let mut preimage = Bytes::new(env);
    preimage.extend_from_array(&prefix_arr);
    preimage.extend_from_array(&domain_be);
    preimage.extend_from_array(&ns_len_be);
    preimage.append(namespace);
    preimage.extend_from_array(&id_len_be);
    preimage.append(raw_id);

    let digest: BytesN<32> = env.crypto().sha256(&preimage).into();
    NamespacedKey {
        domain,
        prefix: BytesN::from_array(env, &prefix_arr),
        digest,
    }
}

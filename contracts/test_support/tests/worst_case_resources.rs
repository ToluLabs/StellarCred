//! Worst-case Soroban resource tests for every supported contract entry point.
//!
//! A happy-path benchmark proves a call fits for *one* input. Soroban charges
//! per CPU instruction, memory byte, ledger entry and ledger byte, and rejects a
//! transaction that crosses any network limit, so what matters is whether the
//! *largest supported* input still fits with headroom. This suite builds the
//! worst case for each entry point (largest proofs and public inputs, the
//! longest retained key set, a full batch, the longest scans), invokes it
//! through the real contracts and the real UltraHonk verifier, and asserts the
//! metered resources stay under a documented ceiling.
//!
//! # What is asserted
//!
//! For every entry point (see [`CEILINGS`]):
//!
//! - CPU instructions, memory bytes, ledger entries read, ledger entries
//!   written, ledger bytes written and contract-event bytes, against a ceiling
//!   set to roughly 1.25x the measured worst case (so a regression fails here
//!   long before it reaches the network limit);
//! - the argument payload size, against the network transaction size limit;
//! - the same invocation against the Stellar mainnet per-transaction limits,
//!   which the host enforces for every call in this file.
//!
//! The ceilings, the supported maxima behind them, and how to update them are
//! documented in `docs/resource-limits.md`.
//!
//! # Reporting
//!
//! Every measurement is printed as one `RESOURCE` line. With
//! `RESOURCE_REPORT=<path>` set, each row is also appended to that file as
//! tab-separated values, which `scripts/resource-report.sh` turns into a
//! markdown table for the CI job summary.
//!
//! # Updating a ceiling
//!
//! Run `RESOURCE_CALIBRATE=1 cargo test -p test_support --test
//! worst_case_resources -- --nocapture --test-threads=1`. In calibrate mode the
//! suite skips the ceiling assertions (the mainnet limits still apply) and
//! prints a ready-to-paste `CEILINGS` row for each measurement.

use std::collections::BTreeSet;
use std::io::Write;
use std::sync::Mutex;

use credential_verifier::ProofItem;
use proof_registry::{FeeTier, ProofSubmission, RevocationReason, StorageDomain};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, String as SorobanString, Symbol, Vec as SVec,
};
use test_support::{
    public_inputs_to_u32, Circuit, Contracts, TrustAction, AGE, AGGREGATE, EMPLOYMENT, FUNDS,
    INCOME, JURISDICTION, KYC, RANGE, SET_MEMBERSHIP,
};

// ── Supported maxima ─────────────────────────────────────────────────────────
//
// These are the inputs the contracts accept today. Where the contract has a hard
// cap the constant mirrors it; where it does not, the value is the maximum this
// suite promises to keep within the limits (see docs/resource-limits.md).

/// `MAX_BATCH_SIZE` in `proof_registry`.
const MAX_BATCH_SIZE: usize = 5;
/// Supported maximum items in one `credential_verifier::batch_verify` call.
/// The contract has no cap; the promise mirrors `MAX_BATCH_SIZE` and stays
/// inside the network transaction size limit (see `docs/resource-limits.md`).
const MAX_VERIFIER_BATCH_SIZE: usize = 5;
const _: () = assert!(MAX_VERIFIER_BATCH_SIZE == MAX_BATCH_SIZE);
/// `MAX_RETIRED_KEYS` in `issuer_registry`.
const MAX_RETIRED_KEYS: u32 = 8;
/// `MAX_NAME_LEN` / `MAX_URL_LEN` / `MAX_LOGO_LEN` in `issuer_registry`.
const MAX_NAME_LEN: usize = 64;
const MAX_URL_LEN: usize = 256;
const MAX_LOGO_LEN: usize = 256;
/// `MAX_PAGE_SIZE` in `issuer_registry::get_issuers_page`.
const MAX_PAGE_SIZE: u32 = 20;
const _: () = assert!(MAX_PAGE_SIZE == 20);
/// `MAX_KEY_RETENTION_SECS` in `issuer_registry`.
const MAX_KEY_RETENTION_SECS: u64 = 366 * 24 * 60 * 60;
/// Longest `Symbol` the host allows.
const MAX_SYMBOL_LEN: usize = 32;
/// Supported maximum credential types on one issuer (contract has no cap).
const MAX_ISSUER_CREDENTIAL_TYPES: u32 = 128;
/// Supported maximum registered issuers (contract has no cap).
const MAX_ISSUERS: u32 = 500;
/// Supported maximum multisig signers on the VK timelock (contract has no cap).
const MAX_VK_SIGNERS: u32 = 50;
/// Supported maximum `trusted_issuers` filter length (contract has no cap).
const MAX_TRUSTED_ISSUERS: u32 = 50;
/// `MAX_FEE_TIERS` in `proof_registry`.
const MAX_FEE_TIERS: u32 = 16;
const _: () = assert!(MAX_FEE_TIERS == 16);
/// `MAX_DISCOUNT_BPS` in `proof_registry` (10_000 bps = 100%).
const MAX_DISCOUNT_BPS: u32 = 10_000;
/// Longest rationale / rejection reason accepted by `issuer_registry`
/// (`MAX_RATIONALE_LEN`), used by the trust-update scenarios.
const MAX_RATIONALE_LEN: usize = 256;
/// Supported maximum length of each variable-length `derive_storage_key`
/// preimage field (`namespace`, `raw_id`). The contract has no cap; the
/// promise keeps the XDR invocation payload inside the transaction size limit.
const MAX_STORAGE_KEY_FIELD_LEN: usize = 256;
/// A 256-bit presentation nonce with full entropy: 32 distinct byte values and
/// a popcount inside the accepted band (`proof_registry` #1087).
const STRONG_NONCE: [u8; 32] = [
    0x9f, 0x1c, 0x4b, 0x82, 0xe7, 0x35, 0x6a, 0xd0, 0x24, 0xb8, 0x51, 0x0e, 0xc3, 0x79, 0xfa, 0x16,
    0x8d, 0x42, 0xe0, 0x65, 0x3b, 0xa9, 0x17, 0xd4, 0x5c, 0x08, 0xf2, 0x91, 0x6e, 0xab, 0x30, 0x77,
];
/// Stellar mainnet `txMaxSizeBytes`.
const NETWORK_TX_MAX_BYTES: u32 = 132_096;
/// Allowance for the transaction envelope, footprint, auth entries and
/// signatures on top of the invocation arguments.
const TX_ENVELOPE_ALLOWANCE: u32 = 8 * 1024;

// ── Ceilings ─────────────────────────────────────────────────────────────────

/// A documented per-entry-point resource ceiling.
#[derive(Clone, Copy)]
struct Ceiling {
    instructions: i64,
    mem_bytes: i64,
    /// Ledger entries read (disk + in-memory).
    read_entries: u32,
    write_entries: u32,
    write_bytes: u32,
    events_bytes: u32,
    /// Invocation argument payload, XDR-encoded.
    arg_bytes: u32,
}

const fn ceil(
    instructions: i64,
    mem_bytes: i64,
    read_entries: u32,
    write_entries: u32,
    write_bytes: u32,
    events_bytes: u32,
    arg_bytes: u32,
) -> Ceiling {
    Ceiling {
        instructions,
        mem_bytes,
        read_entries,
        write_entries,
        write_bytes,
        events_bytes,
        arg_bytes,
    }
}

/// `"<contract>::<function>"` -> ceiling. Generated by `RESOURCE_CALIBRATE=1`;
/// see the module docs. Circuit-specific rows (`verify_proof[kyc]`) share the
/// ceiling of their base name.
const CEILINGS: &[(&str, Ceiling)] = &[
    //CEILINGS-BEGIN
    (
        "credential_verifier::accept_admin",
        ceil(344054, 130351, 4, 3, 3096, 731, 6),
    ),
    (
        "credential_verifier::admin",
        ceil(92302, 38407, 2, 1, 1, 1, 6),
    ),
    (
        "credential_verifier::approve_vk_update",
        ceil(401581, 115161, 5, 3, 5236, 311, 91),
    ),
    (
        "credential_verifier::batch_verify",
        ceil(395424823, 17822008, 17, 1, 1, 1, 105286),
    ),
    (
        "credential_verifier::cancel_admin_proposal",
        ceil(270814, 108643, 4, 3, 3096, 111, 6),
    ),
    (
        "credential_verifier::cancel_vk_proposal",
        ceil(263896, 93632, 5, 3, 91, 236, 91),
    ),
    (
        "credential_verifier::configure_vk_timelock",
        ceil(1138063, 29964, 4, 3, 3106, 271, 2556),
    ),
    (
        "credential_verifier::deprecate_version",
        ceil(219111, 45807, 7, 4, 396, 1, 41),
    ),
    (
        "credential_verifier::execute_vk_update",
        ceil(343737, 104591, 5, 4, 2476, 276, 41),
    ),
    (
        "credential_verifier::get_latest_version",
        ceil(40802, 7791, 3, 1, 1, 1, 31),
    ),
    (
        "credential_verifier::get_vk_proposal",
        ceil(106308, 36752, 3, 1, 1, 1, 41),
    ),
    (
        "credential_verifier::get_vk_timelock_config",
        ceil(89261, 24539, 2, 1, 1, 1, 6),
    ),
    (
        "credential_verifier::grant_role",
        ceil(238762, 103766, 4, 3, 3106, 1, 86),
    ),
    (
        "credential_verifier::has_role",
        ceil(87581, 37503, 2, 1, 1, 1, 86),
    ),
    (
        "credential_verifier::last_upgrade_timestamp",
        ceil(92996, 38552, 2, 1, 1, 1, 6),
    ),
    (
        "credential_verifier::migrate_storage_v2",
        ceil(207326, 92601, 5, 3, 191, 1, 6),
    ),
    (
        "credential_verifier::pending_admin",
        ceil(106857, 40131, 2, 1, 1, 1, 6),
    ),
    (
        "credential_verifier::propose_admin",
        ceil(272612, 106789, 4, 3, 3251, 481, 66),
    ),
    (
        "credential_verifier::propose_vk_update",
        ceil(528158, 90352, 7, 3, 2786, 276, 2301),
    ),
    (
        "credential_verifier::prune_version",
        ceil(146932, 26238, 7, 3, 91, 281, 41),
    ),
    (
        "credential_verifier::refresh_latest_version_ttl",
        ceil(113808, 18911, 6, 2, 91, 1, 31),
    ),
    (
        "credential_verifier::revoke_role",
        ceil(239863, 103916, 4, 3, 3036, 1, 86),
    ),
    (
        "credential_verifier::set_vk",
        ceil(437661, 67391, 7, 4, 2596, 291, 2266),
    ),
    (
        "credential_verifier::storage_schema_version",
        ceil(76913, 48119, 3, 1, 1, 1, 6),
    ),
    (
        "credential_verifier::verify_proof",
        ceil(85099182, 4051752, 5, 1, 1, 1, 23626),
    ),
    (
        "credential_verifier::version",
        ceil(41363, 31072, 2, 1, 1, 1, 6),
    ),
    (
        "gated_pool::deposit",
        ceil(170736, 26429, 7, 3, 271, 291, 91),
    ),
    ("gated_pool::gate", ceil(47373, 6629, 2, 1, 1, 1, 6)),
    ("gated_pool::get_balance", ceil(38813, 6162, 3, 1, 1, 1, 66)),
    (
        "gated_pool::registry_address",
        ceil(37762, 6089, 2, 1, 1, 1, 6),
    ),
    (
        "gated_pool::token_address",
        ceil(37638, 6089, 2, 1, 1, 1, 6),
    ),
    ("gated_pool::version", ceil(26043, 5029, 2, 1, 1, 1, 6)),
    (
        "gated_pool::withdraw",
        ceil(99667, 16446, 5, 3, 271, 291, 91),
    ),
    (
        "issuer_registry::accept_admin",
        ceil(1028469, 448266, 4, 3, 431, 156, 6),
    ),
    ("issuer_registry::admin", ceil(57537, 91489, 2, 1, 1, 1, 6)),
    (
        "issuer_registry::approve_trust_update",
        ceil(3446636, 1143848, 7, 6, 32531, 7091, 6),
    ),
    (
        "issuer_registry::cancel_admin_proposal",
        ceil(784778, 358821, 4, 3, 431, 111, 6),
    ),
    (
        "issuer_registry::cancel_trust_update",
        ceil(1215583, 442742, 4, 3, 431, 116, 6),
    ),
    (
        "issuer_registry::get_issuer",
        ceil(232253, 112472, 3, 1, 1, 1, 66),
    ),
    (
        "issuer_registry::get_issuer_keys",
        ceil(215322, 105231, 5, 1, 1, 1, 66),
    ),
    (
        "issuer_registry::get_issuer_metadata",
        ceil(75834, 92594, 3, 1, 1, 1, 66),
    ),
    (
        "issuer_registry::get_issuer_pubkey",
        ceil(229339, 112122, 3, 1, 1, 1, 66),
    ),
    (
        "issuer_registry::get_issuers",
        ceil(377794, 144939, 3, 1, 1, 1, 6),
    ),
    (
        "issuer_registry::get_issuers_page",
        ceil(390298, 145989, 3, 1, 1, 1, 36),
    ),
    (
        "issuer_registry::grant_role",
        ceil(776056, 356532, 4, 3, 511, 1, 96),
    ),
    (
        "issuer_registry::has_role",
        ceil(61329, 91662, 2, 1, 1, 1, 96),
    ),
    (
        "issuer_registry::is_valid_issuer",
        ceil(509624, 198703, 4, 1, 1, 1, 116),
    ),
    (
        "issuer_registry::is_valid_issuer_key",
        ceil(84358, 92018, 4, 1, 1, 1, 156),
    ),
    (
        "issuer_registry::issuer_count",
        ceil(69487, 89713, 3, 1, 1, 1, 6),
    ),
    (
        "issuer_registry::pending_admin",
        ceil(65249, 92289, 2, 1, 1, 1, 6),
    ),
    (
        "issuer_registry::pending_trust_update",
        ceil(412592, 155787, 2, 1, 1, 1, 6),
    ),
    (
        "issuer_registry::propose_admin",
        ceil(779379, 357526, 4, 3, 521, 156, 66),
    ),
    (
        "issuer_registry::propose_trust_update",
        ceil(897032, 379961, 4, 3, 7581, 6791, 6946),
    ),
    (
        "issuer_registry::refresh_issuer_keys_ttl",
        ceil(590203, 268674, 7, 2, 91, 1, 66),
    ),
    (
        "issuer_registry::register_issuer",
        ceil(2480243, 858593, 7, 5, 32141, 301, 6571),
    ),
    (
        "issuer_registry::reject_trust_update",
        ceil(1217906, 443442, 4, 3, 431, 441, 346),
    ),
    (
        "issuer_registry::revoke_issuer",
        ceil(835197, 359091, 5, 3, 461, 191, 66),
    ),
    (
        "issuer_registry::revoke_issuer_key",
        ceil(1060168, 444686, 6, 3, 271, 376, 156),
    ),
    (
        "issuer_registry::revoke_role",
        ceil(781407, 357504, 4, 3, 431, 1, 96),
    ),
    (
        "issuer_registry::rotate_issuer_key",
        ceil(1257529, 469394, 7, 4, 2516, 471, 171),
    ),
    (
        "issuer_registry::set_issuer_metadata",
        ceil(1248162, 531262, 6, 3, 1066, 1, 816),
    ),
    (
        "issuer_registry::version",
        ceil(48143, 90629, 2, 1, 1, 1, 6),
    ),
    (
        "proof_registry::accept_admin",
        ceil(275244, 79023, 4, 3, 796, 161, 6),
    ),
    ("proof_registry::admin", ceil(61527, 20259, 2, 1, 1, 1, 6)),
    (
        "proof_registry::bump_claim",
        ceil(71347, 17153, 3, 1, 1, 1, 81),
    ),
    (
        "proof_registry::calculate_partner_fee",
        ceil(281764, 62177, 3, 1, 1, 1, 81),
    ),
    (
        "proof_registry::cancel_admin_proposal",
        ceil(213202, 64438, 4, 3, 796, 116, 6),
    ),
    (
        "proof_registry::check_claim",
        ceil(79627, 16593, 3, 1, 1, 1, 2611),
    ),
    (
        "proof_registry::check_delegated_verification",
        ceil(81779, 18394, 4, 1, 1, 1, 131),
    ),
    (
        "proof_registry::claim_expiry",
        ceil(71347, 17153, 3, 1, 1, 1, 81),
    ),
    (
        "proof_registry::claim_partner_rebate",
        ceil(273612, 81494, 5, 3, 91, 326, 81),
    ),
    (
        "proof_registry::configure_fee_tiers",
        ceil(272512, 74927, 4, 3, 2491, 326, 1511),
    ),
    (
        "proof_registry::consume_presentation_nonce",
        ceil(189536, 50284, 3, 2, 231, 321, 116),
    ),
    (
        "proof_registry::derive_storage_key",
        ceil(172336, 39704, 2, 1, 1, 1, 686),
    ),
    (
        "proof_registry::estimate_proof_resources",
        ceil(85456647, 4135834, 9, 1, 1, 1, 23851),
    ),
    (
        "proof_registry::get_claimable_rebate",
        ceil(142729, 39151, 3, 1, 1, 1, 81),
    ),
    (
        "proof_registry::get_fee_config",
        ceil(216262, 47572, 2, 1, 1, 1, 6),
    ),
    (
        "proof_registry::get_partner_volume",
        ceil(251309, 51042, 3, 1, 1, 1, 66),
    ),
    (
        "proof_registry::get_record",
        ceil(65409, 17169, 3, 1, 1, 1, 81),
    ),
    (
        "proof_registry::grant_role",
        ceil(210804, 62834, 4, 3, 866, 1, 86),
    ),
    (
        "proof_registry::grant_verification",
        ceil(211712, 66696, 5, 3, 331, 321, 146),
    ),
    (
        "proof_registry::has_role",
        ceil(64191, 20274, 2, 1, 1, 1, 86),
    ),
    (
        "proof_registry::is_nullifier_used",
        ceil(47322, 13952, 3, 1, 1, 1, 116),
    ),
    (
        "proof_registry::is_presentation_nonce_used",
        ceil(93153, 31724, 3, 1, 1, 1, 116),
    ),
    (
        "proof_registry::is_verified",
        ceil(80836, 16733, 3, 1, 1, 1, 2596),
    ),
    (
        "proof_registry::issuer_registry_address",
        ceil(65444, 20307, 2, 1, 1, 1, 6),
    ),
    (
        "proof_registry::last_migration_timestamp",
        ceil(66512, 20147, 2, 1, 1, 1, 6),
    ),
    (
        "proof_registry::migrate_data",
        ceil(200722, 60612, 4, 3, 866, 1, 6),
    ),
    (
        "proof_registry::migrate_record",
        ceil(153517, 45017, 5, 2, 91, 1, 81),
    ),
    (
        "proof_registry::pause",
        ceil(206021, 62336, 4, 3, 866, 236, 6),
    ),
    (
        "proof_registry::pending_admin",
        ceil(71234, 21059, 2, 1, 1, 1, 6),
    ),
    (
        "proof_registry::proof_record_schema_version",
        ceil(63776, 20149, 2, 1, 1, 1, 6),
    ),
    (
        "proof_registry::propose_admin",
        ceil(210067, 63143, 4, 3, 886, 161, 66),
    ),
    (
        "proof_registry::record_nullifier",
        ceil(164426, 42531, 3, 2, 221, 321, 116),
    ),
    (
        "proof_registry::record_partner_verification",
        ceil(659954, 166311, 6, 4, 826, 451, 81),
    ),
    (
        "proof_registry::revoke",
        ceil(299223, 80713, 8, 3, 546, 351, 141),
    ),
    (
        "proof_registry::revoke_all",
        ceil(498752, 135199, 11, 8, 91, 1711, 66),
    ),
    (
        "proof_registry::revoke_proof",
        ceil(151754, 49121, 5, 3, 91, 281, 81),
    ),
    (
        "proof_registry::revoke_role",
        ceil(211308, 62984, 4, 3, 796, 1, 86),
    ),
    (
        "proof_registry::revoke_verification",
        ceil(139168, 46499, 5, 3, 91, 286, 131),
    ),
    (
        "proof_registry::submit_aggregate_proof",
        ceil(85816502, 4237183, 13, 4, 1011, 721, 23851),
    ),
    (
        "proof_registry::submit_proof",
        ceil(79944624, 3699307, 12, 3, 566, 376, 21381),
    ),
    (
        "proof_registry::submit_proof_with_nullifier",
        ceil(79349761, 3671481, 13, 4, 766, 681, 21111),
    ),
    (
        "proof_registry::submit_proofs",
        ceil(406058059, 22516312, 36, 7, 2416, 1821, 119716),
    ),
    (
        "proof_registry::unpause",
        ceil(208471, 62809, 4, 3, 866, 236, 6),
    ),
    (
        "proof_registry::verifier_address",
        ceil(62968, 20169, 2, 1, 1, 1, 6),
    ),
    (
        "proof_registry::verify_nonce_entropy",
        ceil(41742, 18234, 2, 1, 1, 1, 66),
    ),
    ("proof_registry::version", ceil(39291, 18064, 2, 1, 1, 1, 6)),
    //CEILINGS-END
];

fn ceiling_for(name: &str) -> Option<Ceiling> {
    let base = name.split('[').next().unwrap_or(name);
    CEILINGS.iter().find(|(n, _)| *n == base).map(|(_, c)| *c)
}

// ── Measurement plumbing ─────────────────────────────────────────────────────

static REPORT: Mutex<()> = Mutex::new(());
static MEASURED: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Ledger time every scenario runs at.
const NOW: u64 = 1_700_000_000;

fn calibrating() -> bool {
    std::env::var_os("RESOURCE_CALIBRATE").is_some()
}

/// A fresh environment. The host enforces the mainnet per-transaction limits
/// by default, so any call that exceeds a network limit fails outright.
fn env() -> Env {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    env
}

/// XDR size of an invocation's arguments, as a lower bound on its payload.
fn arg_bytes<T: ToXdr>(env: &Env, args: T) -> u32 {
    args.to_xdr(env).len()
}

/// Record the resources of the last top-level invocation and check them against
/// the entry point's ceiling. `name` is `"<contract>::<function>"`.
fn record(env: &Env, name: &str, args: u32) {
    let r = env.cost_estimate().resources();
    let reads = r.disk_read_entries + r.memory_read_entries;
    let row = [
        name.to_string(),
        r.instructions.to_string(),
        r.mem_bytes.to_string(),
        reads.to_string(),
        r.write_entries.to_string(),
        r.write_bytes.to_string(),
        r.contract_events_size_bytes.to_string(),
        args.to_string(),
    ];
    println!("RESOURCE\t{}", row.join("\t"));
    MEASURED
        .lock()
        .unwrap()
        .insert(name.split('[').next().unwrap_or(name).to_string());
    if let Some(path) = std::env::var_os("RESOURCE_REPORT") {
        let _guard = REPORT.lock().unwrap();
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .expect("open RESOURCE_REPORT");
        writeln!(f, "{}", row.join("\t")).unwrap();
    }

    // The payload must fit the network transaction size with room for the
    // envelope, regardless of calibration.
    assert!(
        args + TX_ENVELOPE_ALLOWANCE <= NETWORK_TX_MAX_BYTES,
        "{name}: argument payload {args} B + {TX_ENVELOPE_ALLOWANCE} B envelope exceeds the \
         {NETWORK_TX_MAX_BYTES} B network transaction size limit"
    );

    if calibrating() {
        let up = |v: i64| v + v / 4 + 1;
        println!(
            "CEILING\t    (\"{}\", ceil({}, {}, {}, {}, {}, {}, {})),",
            name.split('[').next().unwrap_or(name),
            up(r.instructions),
            up(r.mem_bytes),
            reads + 1,
            r.write_entries + 1,
            up(r.write_bytes as i64),
            up(r.contract_events_size_bytes as i64),
            up(args as i64)
        );
        return;
    }

    let c = ceiling_for(name)
        .unwrap_or_else(|| panic!("{name}: no entry in CEILINGS; run with RESOURCE_CALIBRATE=1"));
    let mut over: Vec<String> = Vec::new();
    let mut check = |metric: &str, got: i64, max: i64| {
        if got > max {
            over.push(format!(
                "{metric}: {got} > ceiling {max} (+{:.1}%)",
                (got - max) as f64 * 100.0 / max.max(1) as f64
            ));
        }
    };
    check("instructions", r.instructions, c.instructions);
    check("mem_bytes", r.mem_bytes, c.mem_bytes);
    check("read_entries", reads as i64, c.read_entries as i64);
    check(
        "write_entries",
        r.write_entries as i64,
        c.write_entries as i64,
    );
    check("write_bytes", r.write_bytes as i64, c.write_bytes as i64);
    check(
        "events_bytes",
        r.contract_events_size_bytes as i64,
        c.events_bytes as i64,
    );
    check("arg_bytes", args as i64, c.arg_bytes as i64);
    assert!(
        over.is_empty(),
        "{name} exceeded its documented resource ceiling:\n  {}\nIf this growth is intended, \
         recalibrate (see the module docs) and update docs/resource-limits.md.",
        over.join("\n  ")
    );
}

/// Run `call`, then record its resources under `name`.
macro_rules! measure {
    ($env:expr, $name:expr, $args:expr, $call:expr) => {{
        let args = arg_bytes($env, $args);
        let out = $call;
        record($env, $name, args);
        out
    }};
}

// ── Builders ─────────────────────────────────────────────────────────────────

fn key(env: &Env, n: u32) -> BytesN<64> {
    let mut b = [0u8; 64];
    b[..4].copy_from_slice(&n.to_be_bytes());
    b[63] = 1;
    BytesN::from_array(env, &b)
}

fn type_n(env: &Env, n: u32) -> Symbol {
    Symbol::new(env, &format!("t{n:031}"))
}

fn max_string(env: &Env, len: usize) -> SorobanString {
    SorobanString::from_str(env, &"x".repeat(len))
}

const ALL: [&Circuit; 8] = [
    &KYC,
    &AGE,
    &INCOME,
    &FUNDS,
    &RANGE,
    &JURISDICTION,
    &EMPLOYMENT,
    &SET_MEMBERSHIP,
];

// ── issuer_registry ──────────────────────────────────────────────────────────

fn issuer_registry_worst_case() {
    let env = env();
    let c = Contracts::deploy(&env);
    let ir = &c.issuers;
    let one: SVec<Symbol> = SVec::from_array(&env, [symbol_short!("kyc")]);

    // A full registry: every call below runs against MAX_ISSUERS issuers.
    let mut ids = std::vec::Vec::new();
    for i in 0..MAX_ISSUERS {
        let id = Address::generate(&env);
        ir.register_issuer(&id, &key(&env, i), &one);
        ids.push(id);
    }

    // The widest issuer: MAX_ISSUERS_CREDENTIAL_TYPES types of MAX_SYMBOL_LEN chars.
    let mut wide_types = SVec::new(&env);
    for i in 0..MAX_ISSUER_CREDENTIAL_TYPES {
        wide_types.push_back(type_n(&env, i));
    }
    assert_eq!(type_n(&env, 0).to_string().len(), MAX_SYMBOL_LEN);
    let wide = Address::generate(&env);
    let wide_key = key(&env, 10_000);
    measure!(
        &env,
        "issuer_registry::register_issuer",
        (wide.clone(), wide_key.clone(), wide_types.clone()),
        ir.register_issuer(&wide, &wide_key, &wide_types)
    );

    // Scans: the credential type that sits last in the widest issuer.
    let last_type = type_n(&env, MAX_ISSUER_CREDENTIAL_TYPES - 1);
    measure!(
        &env,
        "issuer_registry::is_valid_issuer",
        (wide.clone(), last_type.clone()),
        ir.is_valid_issuer(&wide, &last_type)
    );
    measure!(
        &env,
        "issuer_registry::get_issuer",
        (wide.clone(),),
        ir.get_issuer(&wide)
    );
    measure!(
        &env,
        "issuer_registry::get_issuer_pubkey",
        (wide.clone(),),
        ir.get_issuer_pubkey(&wide)
    );
    measure!(&env, "issuer_registry::get_issuers", (), ir.get_issuers());
    measure!(
        &env,
        "issuer_registry::get_issuers_page",
        (MAX_ISSUERS - 5, u32::MAX),
        ir.get_issuers_page(&(MAX_ISSUERS - 5), &u32::MAX)
    );
    measure!(&env, "issuer_registry::issuer_count", (), ir.issuer_count());

    // Key rotation at the retention cap: MAX_RETIRED_KEYS - 1 retired keys
    // already held, so this is the largest rotation that still succeeds.
    let rot = ids[MAX_ISSUERS as usize / 2].clone();
    let until = NOW + MAX_KEY_RETENTION_SECS;
    for i in 0..(MAX_RETIRED_KEYS - 1) {
        ir.rotate_issuer_key(&rot, &key(&env, 20_000 + i), &until);
    }
    let new_key = key(&env, 20_000 + MAX_RETIRED_KEYS);
    measure!(
        &env,
        "issuer_registry::rotate_issuer_key",
        (rot.clone(), new_key.clone(), until),
        ir.rotate_issuer_key(&rot, &new_key, &until)
    );
    let oldest = key(&env, 0); // placeholder replaced below
    let _ = oldest;
    let keys = ir.get_issuer_keys(&rot);
    let retired = keys.get(0).unwrap().pubkey;
    measure!(
        &env,
        "issuer_registry::get_issuer_keys",
        (rot.clone(),),
        ir.get_issuer_keys(&rot)
    );
    measure!(
        &env,
        "issuer_registry::is_valid_issuer_key",
        (rot.clone(), retired.clone()),
        ir.is_valid_issuer_key(&rot, &retired)
    );
    measure!(
        &env,
        "issuer_registry::refresh_issuer_keys_ttl",
        (rot.clone(),),
        ir.refresh_issuer_keys_ttl(&rot)
    );
    measure!(
        &env,
        "issuer_registry::revoke_issuer_key",
        (rot.clone(), retired.clone()),
        ir.revoke_issuer_key(&rot, &retired)
    );

    // Metadata at the maximum field lengths.
    let name = Some(max_string(&env, MAX_NAME_LEN));
    let url = Some(max_string(&env, MAX_URL_LEN));
    let logo = Some(max_string(&env, MAX_LOGO_LEN));
    measure!(
        &env,
        "issuer_registry::set_issuer_metadata",
        (wide.clone(), name.clone(), url.clone(), logo.clone()),
        ir.set_issuer_metadata(&wide, &name, &url, &logo)
    );
    measure!(
        &env,
        "issuer_registry::get_issuer_metadata",
        (wide.clone(),),
        ir.get_issuer_metadata(&wide)
    );

    // Removing the first issuer of the full list shifts the most entries.
    measure!(
        &env,
        "issuer_registry::revoke_issuer",
        (ids[0].clone(),),
        ir.revoke_issuer(&ids[0])
    );

    // Roles and admin handover.
    let delegate = Address::generate(&env);
    let role = Symbol::new(&env, "issuer_manager");
    measure!(
        &env,
        "issuer_registry::grant_role",
        (role.clone(), delegate.clone()),
        ir.grant_role(&role, &delegate)
    );
    measure!(
        &env,
        "issuer_registry::has_role",
        (role.clone(), delegate.clone()),
        ir.has_role(&role, &delegate)
    );
    measure!(
        &env,
        "issuer_registry::revoke_role",
        (role.clone(), delegate.clone()),
        ir.revoke_role(&role, &delegate)
    );
    let next = Address::generate(&env);
    measure!(
        &env,
        "issuer_registry::propose_admin",
        (next.clone(),),
        ir.propose_admin(&next)
    );
    measure!(
        &env,
        "issuer_registry::pending_admin",
        (),
        ir.pending_admin()
    );
    measure!(
        &env,
        "issuer_registry::cancel_admin_proposal",
        (),
        ir.cancel_admin_proposal()
    );
    ir.propose_admin(&next);
    measure!(&env, "issuer_registry::accept_admin", (), ir.accept_admin());
    measure!(&env, "issuer_registry::admin", (), ir.admin());
    measure!(&env, "issuer_registry::version", (), ir.version());

    // Trust updates (#901): the widest `TrustAction` (a registration carrying
    // the maximum credential-type set) with a maximum-length rationale, so the
    // pending entry, the vote event payload and the executed registration are
    // all measured at their largest.
    let rationale = max_string(&env, MAX_RATIONALE_LEN);
    let mut action_types = SVec::new(&env);
    for i in 0..MAX_ISSUER_CREDENTIAL_TYPES {
        action_types.push_back(type_n(&env, i));
    }
    let action =
        TrustAction::RegisterIssuer(Address::generate(&env), key(&env, 30_000), action_types);
    measure!(
        &env,
        "issuer_registry::propose_trust_update",
        (action.clone(), rationale.clone()),
        ir.propose_trust_update(&action, &rationale)
    );
    measure!(
        &env,
        "issuer_registry::pending_trust_update",
        (),
        ir.pending_trust_update()
    );
    measure!(
        &env,
        "issuer_registry::cancel_trust_update",
        (),
        ir.cancel_trust_update()
    );
    ir.propose_trust_update(&action, &rationale);
    measure!(
        &env,
        "issuer_registry::reject_trust_update",
        (rationale.clone(),),
        ir.reject_trust_update(&rationale)
    );
    // Approving executes the underlying registration, so it carries the whole
    // write path: the passed proposal is replaced by a second admin holder
    // (self-approval is rejected).
    ir.propose_trust_update(&action, &rationale);
    ir.grant_role(&symbol_short!("admin"), &Address::generate(&env));
    measure!(
        &env,
        "issuer_registry::approve_trust_update",
        (),
        ir.approve_trust_update()
    );
}

// ── credential_verifier ──────────────────────────────────────────────────────

fn credential_verifier_worst_case() {
    let env = env();
    let c = Contracts::deploy(&env);
    let v = &c.verifier;

    // Every circuit's real VK is the same size, but each verifies a different
    // proof shape, so each is measured and the ceiling covers the worst.
    for circuit in ALL.iter().copied().chain([&AGGREGATE]) {
        let ct = circuit.ct(&env);
        let vk = circuit.vk_bytes(&env);
        measure!(
            &env,
            &format!("credential_verifier::set_vk[{}]", circuit.name),
            (ct.clone(), 1u32, vk.clone()),
            v.set_vk(&ct, &1u32, &vk)
        );
    }
    for circuit in ALL.iter().copied().chain([&AGGREGATE]) {
        let (ct, proof, pi) = (
            circuit.ct(&env),
            circuit.proof_bytes(&env),
            circuit.public_inputs_bytes(&env),
        );
        measure!(
            &env,
            &format!("credential_verifier::verify_proof[{}]", circuit.name),
            (ct.clone(), proof.clone(), pi.clone(), None::<u32>),
            v.verify_proof(&ct, &proof, &pi, &None)
        );
    }

    // Version lifecycle: v2 supersedes v1, v1 is deprecated, then pruned once
    // the maximum proof validity window has passed.
    let kyc = KYC.ct(&env);
    v.set_vk(&kyc, &2u32, &KYC.vk_bytes(&env));
    measure!(
        &env,
        "credential_verifier::get_latest_version",
        (kyc.clone(),),
        v.get_latest_version(&kyc)
    );
    measure!(
        &env,
        "credential_verifier::refresh_latest_version_ttl",
        (kyc.clone(),),
        v.refresh_latest_version_ttl(&kyc)
    );
    measure!(
        &env,
        "credential_verifier::deprecate_version",
        (kyc.clone(), 1u32),
        v.deprecate_version(&kyc, &1u32)
    );
    env.ledger().set_timestamp(NOW + 90 * 86_400 + 1);
    measure!(
        &env,
        "credential_verifier::prune_version",
        (kyc.clone(), 1u32),
        v.prune_version(&kyc, &1u32)
    );

    // Multisig timelock at the supported signer maximum, with every signer
    // required, so the proposal carries MAX_VK_SIGNERS approvals.
    let signers: std::vec::Vec<Address> = (0..MAX_VK_SIGNERS)
        .map(|_| Address::generate(&env))
        .collect();
    let mut signer_vec = SVec::new(&env);
    for s in &signers {
        signer_vec.push_back(s.clone());
    }
    let delay = 3_600u64;
    measure!(
        &env,
        "credential_verifier::configure_vk_timelock",
        (signer_vec.clone(), MAX_VK_SIGNERS, delay),
        v.configure_vk_timelock(&signer_vec, &MAX_VK_SIGNERS, &delay)
    );
    measure!(
        &env,
        "credential_verifier::get_vk_timelock_config",
        (),
        v.get_vk_timelock_config()
    );

    let vk = KYC.vk_bytes(&env);
    let last = signers.last().unwrap().clone();
    measure!(
        &env,
        "credential_verifier::propose_vk_update",
        (last.clone(), kyc.clone(), 3u32, vk.clone()),
        v.propose_vk_update(&last, &kyc, &3u32, &vk)
    );
    for s in &signers[..signers.len() - 2] {
        v.approve_vk_update(s, &kyc, &3u32);
    }
    let closer = signers[signers.len() - 2].clone();
    measure!(
        &env,
        "credential_verifier::approve_vk_update",
        (closer.clone(), kyc.clone(), 3u32),
        v.approve_vk_update(&closer, &kyc, &3u32)
    );
    measure!(
        &env,
        "credential_verifier::get_vk_proposal",
        (kyc.clone(), 3u32),
        v.get_vk_proposal(&kyc, &3u32)
    );
    env.ledger().set_timestamp(NOW + 90 * 86_400 + 1 + delay);
    measure!(
        &env,
        "credential_verifier::execute_vk_update",
        (kyc.clone(), 3u32),
        v.execute_vk_update(&kyc, &3u32)
    );

    v.propose_vk_update(&last, &kyc, &4u32, &vk);
    for s in &signers[..signers.len() - 1] {
        v.approve_vk_update(s, &kyc, &4u32);
    }
    measure!(
        &env,
        "credential_verifier::cancel_vk_proposal",
        (last.clone(), kyc.clone(), 4u32),
        v.cancel_vk_proposal(&last, &kyc, &4u32)
    );

    // Batch verification (#1015) at the supported batch maximum, every item a
    // real proof, so the batch is the heaviest call the verifier accepts.
    let mut items = SVec::new(&env);
    for circuit in ALL.iter().copied().take(MAX_VERIFIER_BATCH_SIZE) {
        items.push_back(ProofItem {
            credential_type: circuit.ct(&env),
            proof: circuit.proof_bytes(&env),
            public_inputs: circuit.public_inputs_bytes(&env),
            vk_version: None,
        });
    }
    assert_eq!(items.len() as usize, MAX_VERIFIER_BATCH_SIZE);
    measure!(
        &env,
        "credential_verifier::batch_verify",
        (items.clone(),),
        v.batch_verify(&items)
    );

    // Storage schema migration guard (#1016): the measured migration is the
    // write path (schema 1 -> 2), matching the state every deployment starts
    // in. Runs while the admin role is still held.
    measure!(
        &env,
        "credential_verifier::storage_schema_version",
        (),
        v.storage_schema_version()
    );
    measure!(
        &env,
        "credential_verifier::migrate_storage_v2",
        (),
        v.migrate_storage_v2()
    );

    let delegate = Address::generate(&env);
    let role = symbol_short!("admin");
    measure!(
        &env,
        "credential_verifier::grant_role",
        (role.clone(), delegate.clone()),
        v.grant_role(&role, &delegate)
    );
    measure!(
        &env,
        "credential_verifier::has_role",
        (role.clone(), delegate.clone()),
        v.has_role(&role, &delegate)
    );
    measure!(
        &env,
        "credential_verifier::revoke_role",
        (role.clone(), delegate.clone()),
        v.revoke_role(&role, &delegate)
    );
    let next = Address::generate(&env);
    measure!(
        &env,
        "credential_verifier::propose_admin",
        (next.clone(),),
        v.propose_admin(&next)
    );
    measure!(
        &env,
        "credential_verifier::pending_admin",
        (),
        v.pending_admin()
    );
    measure!(
        &env,
        "credential_verifier::cancel_admin_proposal",
        (),
        v.cancel_admin_proposal()
    );
    v.propose_admin(&next);
    measure!(
        &env,
        "credential_verifier::accept_admin",
        (),
        v.accept_admin()
    );
    measure!(&env, "credential_verifier::admin", (), v.admin());
    measure!(
        &env,
        "credential_verifier::last_upgrade_timestamp",
        (),
        v.last_upgrade_timestamp()
    );
    measure!(&env, "credential_verifier::version", (), v.version());
}

// ── proof_registry ───────────────────────────────────────────────────────────

fn proof_registry_worst_case() {
    let env = env();
    let c = Contracts::deploy(&env);
    let r = &c.registry;
    let expiry = NOW + 9_999;

    // One issuer + VK per circuit; each circuit's real proof is submitted for
    // its own holder, so the largest proof / public-input shape is measured.
    let mut issuers = std::collections::BTreeMap::new();
    for circuit in ALL {
        issuers.insert(circuit.name, c.enable(&env, circuit));
    }
    for circuit in ALL {
        let holder = Address::generate(&env);
        let issuer = issuers[circuit.name].clone();
        let (ct, proof, pi) = (
            circuit.ct(&env),
            circuit.proof_bytes(&env),
            circuit.public_inputs_bytes(&env),
        );
        measure!(
            &env,
            &format!("proof_registry::submit_proof[{}]", circuit.name),
            (
                holder.clone(),
                issuer.clone(),
                ct.clone(),
                proof.clone(),
                pi.clone(),
                None::<u32>,
                expiry
            ),
            r.submit_proof(&holder, &issuer, &ct, &proof, &pi, &None, &expiry)
        );
    }

    // Nullifier-bound submission, and the nullifier primitives.
    let holder = Address::generate(&env);
    let kyc_issuer = issuers["kyc"].clone();
    let (ct, proof, pi) = (
        KYC.ct(&env),
        KYC.proof_bytes(&env),
        KYC.public_inputs_bytes(&env),
    );
    let ctx = BytesN::from_array(&env, &[7u8; 32]);
    let nul = BytesN::from_array(&env, &[9u8; 32]);
    measure!(
        &env,
        "proof_registry::submit_proof_with_nullifier",
        (
            holder.clone(),
            kyc_issuer.clone(),
            ct.clone(),
            proof.clone(),
            pi.clone(),
            None::<u32>,
            expiry,
            ctx.clone(),
            nul.clone()
        ),
        r.submit_proof_with_nullifier(
            &holder,
            &kyc_issuer,
            &ct,
            &proof,
            &pi,
            &None,
            &expiry,
            &ctx,
            &nul
        )
    );
    measure!(
        &env,
        "proof_registry::is_nullifier_used",
        (ctx.clone(), nul.clone()),
        r.is_nullifier_used(&ctx, &nul)
    );
    let nul2 = BytesN::from_array(&env, &[10u8; 32]);
    measure!(
        &env,
        "proof_registry::record_nullifier",
        (ctx.clone(), nul2.clone()),
        r.record_nullifier(&ctx, &nul2)
    );

    // A full batch of MAX_BATCH_SIZE different credentials.
    let batch_holder = Address::generate(&env);
    let mut subs = SVec::new(&env);
    for circuit in [&KYC, &AGE, &INCOME, &FUNDS, &JURISDICTION] {
        subs.push_back(ProofSubmission {
            credential_type: circuit.ct(&env),
            proof: circuit.proof_bytes(&env),
            public_inputs: public_inputs_to_u32(&env, circuit.public_inputs),
            issuer_id: issuers[circuit.name].clone(),
            expiry,
            vk_version: None,
        });
    }
    assert_eq!(subs.len() as usize, MAX_BATCH_SIZE);
    measure!(
        &env,
        "proof_registry::submit_proofs",
        (batch_holder.clone(), subs.clone()),
        r.submit_proofs(&batch_holder, &subs)
    );

    // The N=2 aggregate proof (KYC + age), the largest public-input set.
    let agg_issuer = c.register_issuer_for(&env, &KYC, &["kyc", "age"]);
    c.set_vk(&env, &AGGREGATE, 1);
    let agg_holder = Address::generate(&env);
    let call = c.aggregate_call(&env, &agg_issuer, &[expiry, expiry]);
    let agg_args = (
        agg_holder.clone(),
        call.issuer_ids.clone(),
        call.credential_types.clone(),
        call.proof.clone(),
        call.public_inputs.clone(),
        call.expiries.clone(),
    );
    measure!(
        &env,
        "proof_registry::submit_aggregate_proof",
        agg_args,
        r.submit_aggregate_proof(
            &agg_holder,
            &call.issuer_ids,
            &call.credential_types,
            &call.proof,
            &call.public_inputs,
            &call.expiries
        )
    );

    // The dry-run estimator runs the full aggregate verification path.
    let est_args = (
        agg_holder.clone(),
        call.issuer_ids.clone(),
        call.credential_types.clone(),
        call.proof.clone(),
        call.public_inputs.clone(),
        call.expiries.clone(),
    );
    measure!(
        &env,
        "proof_registry::estimate_proof_resources",
        est_args,
        r.estimate_proof_resources(
            &agg_holder,
            &call.issuer_ids,
            &call.credential_types,
            &call.proof,
            &call.public_inputs,
            &call.expiries
        )
    );

    // Reads against the longest supported trusted-issuer filter (the real
    // issuer sits last, so the filter scans to the end).
    let mut trusted = SVec::new(&env);
    for _ in 0..MAX_TRUSTED_ISSUERS - 1 {
        trusted.push_back(Address::generate(&env));
    }
    trusted.push_back(kyc_issuer.clone());
    let some = Some(trusted.clone());
    measure!(
        &env,
        "proof_registry::is_verified",
        (holder.clone(), ct.clone(), some.clone()),
        r.is_verified(&holder, &ct, &some)
    );
    let th = Some(1u64);
    measure!(
        &env,
        "proof_registry::check_claim",
        (holder.clone(), ct.clone(), th, some.clone()),
        r.check_claim(&holder, &ct, &th, &some)
    );
    measure!(
        &env,
        "proof_registry::get_record",
        (holder.clone(), ct.clone()),
        r.get_record(&holder, &ct)
    );
    measure!(
        &env,
        "proof_registry::claim_expiry",
        (holder.clone(), ct.clone()),
        r.claim_expiry(&holder, &ct)
    );
    measure!(
        &env,
        "proof_registry::bump_claim",
        (holder.clone(), ct.clone()),
        r.bump_claim(&holder, &ct)
    );

    // Delegation.
    let verifier_addr = Address::generate(&env);
    measure!(
        &env,
        "proof_registry::grant_verification",
        (holder.clone(), verifier_addr.clone(), ct.clone(), expiry),
        r.grant_verification(&holder, &verifier_addr, &ct, &expiry)
    );
    measure!(
        &env,
        "proof_registry::check_delegated_verification",
        (holder.clone(), verifier_addr.clone(), ct.clone()),
        r.check_delegated_verification(&holder, &verifier_addr, &ct)
    );
    measure!(
        &env,
        "proof_registry::revoke_verification",
        (holder.clone(), verifier_addr.clone(), ct.clone()),
        r.revoke_verification(&holder, &verifier_addr, &ct)
    );

    // Revocation: issuer revoke, single holder revoke, and revoke_all on a
    // holder that carries every credential type revoke_all sweeps.
    let reason = Some(RevocationReason::Fraud);
    measure!(
        &env,
        "proof_registry::revoke",
        (kyc_issuer.clone(), holder.clone(), ct.clone(), reason),
        r.revoke(&kyc_issuer, &holder, &ct, &reason)
    );
    let age_ct = AGE.ct(&env);
    let age_holder = Address::generate(&env);
    r.submit_proof(
        &age_holder,
        &issuers["age"],
        &age_ct,
        &AGE.proof_bytes(&env),
        &AGE.public_inputs_bytes(&env),
        &None,
        &expiry,
    );
    measure!(
        &env,
        "proof_registry::revoke_proof",
        (age_holder.clone(), age_ct.clone()),
        r.revoke_proof(&age_holder, &age_ct)
    );
    let all_holder = Address::generate(&env);
    for circuit in [&KYC, &AGE, &INCOME, &FUNDS, &JURISDICTION, &EMPLOYMENT] {
        r.submit_proof(
            &all_holder,
            &issuers[circuit.name],
            &circuit.ct(&env),
            &circuit.proof_bytes(&env),
            &circuit.public_inputs_bytes(&env),
            &None,
            &expiry,
        );
    }
    measure!(
        &env,
        "proof_registry::revoke_all",
        (all_holder.clone(),),
        r.revoke_all(&all_holder)
    );

    // Admin: migrations, pause, roles, admin handover, getters.
    r.submit_proof(
        &all_holder,
        &issuers["kyc"],
        &KYC.ct(&env),
        &KYC.proof_bytes(&env),
        &KYC.public_inputs_bytes(&env),
        &None,
        &expiry,
    );
    measure!(
        &env,
        "proof_registry::migrate_record",
        (all_holder.clone(), KYC.ct(&env)),
        r.migrate_record(&all_holder, &KYC.ct(&env))
    );
    measure!(&env, "proof_registry::migrate_data", (), r.migrate_data());
    measure!(
        &env,
        "proof_registry::proof_record_schema_version",
        (),
        r.proof_record_schema_version()
    );
    measure!(
        &env,
        "proof_registry::last_migration_timestamp",
        (),
        r.last_migration_timestamp()
    );
    measure!(&env, "proof_registry::pause", (), r.pause());
    measure!(&env, "proof_registry::unpause", (), r.unpause());
    measure!(
        &env,
        "proof_registry::verifier_address",
        (),
        r.verifier_address()
    );
    measure!(
        &env,
        "proof_registry::issuer_registry_address",
        (),
        r.issuer_registry_address()
    );
    let delegate = Address::generate(&env);
    let role = symbol_short!("pauser");
    measure!(
        &env,
        "proof_registry::grant_role",
        (role.clone(), delegate.clone()),
        r.grant_role(&role, &delegate)
    );
    measure!(
        &env,
        "proof_registry::has_role",
        (role.clone(), delegate.clone()),
        r.has_role(&role, &delegate)
    );
    measure!(
        &env,
        "proof_registry::revoke_role",
        (role.clone(), delegate.clone()),
        r.revoke_role(&role, &delegate)
    );
    let next = Address::generate(&env);
    measure!(
        &env,
        "proof_registry::propose_admin",
        (next.clone(),),
        r.propose_admin(&next)
    );
    measure!(&env, "proof_registry::pending_admin", (), r.pending_admin());
    measure!(
        &env,
        "proof_registry::cancel_admin_proposal",
        (),
        r.cancel_admin_proposal()
    );
    r.propose_admin(&next);
    measure!(&env, "proof_registry::accept_admin", (), r.accept_admin());
    measure!(&env, "proof_registry::admin", (), r.admin());
    measure!(&env, "proof_registry::version", (), r.version());

    // Presentation nonces (#1087): a full-entropy 256-bit nonce, consumed in a
    // fresh session context so the write path (hash + persistent set + TTL
    // bump + event) is measured rather than the replay rejection.
    let nonce = Bytes::from_slice(&env, &STRONG_NONCE);
    let session = BytesN::from_array(&env, &[0x5a; 32]);
    measure!(
        &env,
        "proof_registry::verify_nonce_entropy",
        (nonce.clone(),),
        r.verify_nonce_entropy(&nonce)
    );
    measure!(
        &env,
        "proof_registry::is_presentation_nonce_used",
        (session.clone(), nonce.clone()),
        r.is_presentation_nonce_used(&session, &nonce)
    );
    measure!(
        &env,
        "proof_registry::consume_presentation_nonce",
        (session.clone(), nonce.clone()),
        r.consume_presentation_nonce(&session, &nonce)
    );

    // Partner fee tiering and rebates (#1021) at the maximum tier count: every
    // tier ascending so the walk visits all 16, and the top tier discounting
    // 100% so the rebate accrual path runs and writes the rebate entry.
    let mut tiers = SVec::new(&env);
    for i in 0..MAX_FEE_TIERS {
        tiers.push_back(FeeTier {
            min_volume: u64::from(i + 1) * 1_000,
            discount_bps: if i + 1 == MAX_FEE_TIERS {
                MAX_DISCOUNT_BPS
            } else {
                (i + 1) * 500
            },
        });
    }
    assert_eq!(tiers.len(), MAX_FEE_TIERS);
    let base_fee = 1_000_000i128;
    let epoch_duration = 86_400u64;
    measure!(
        &env,
        "proof_registry::configure_fee_tiers",
        (base_fee, epoch_duration, tiers.clone()),
        r.configure_fee_tiers(&base_fee, &epoch_duration, &tiers)
    );
    measure!(
        &env,
        "proof_registry::get_fee_config",
        (),
        r.get_fee_config()
    );
    let partner = Address::generate(&env);
    let count = 1_000_000u64;
    measure!(
        &env,
        "proof_registry::calculate_partner_fee",
        (partner.clone(), count),
        r.calculate_partner_fee(&partner, &count)
    );
    measure!(
        &env,
        "proof_registry::record_partner_verification",
        (partner.clone(), count),
        r.record_partner_verification(&partner, &count)
    );
    measure!(
        &env,
        "proof_registry::get_partner_volume",
        (partner.clone(),),
        r.get_partner_volume(&partner)
    );
    let epoch = env.ledger().timestamp() / epoch_duration;
    measure!(
        &env,
        "proof_registry::get_claimable_rebate",
        (partner.clone(), epoch),
        r.get_claimable_rebate(&partner, &epoch)
    );
    measure!(
        &env,
        "proof_registry::claim_partner_rebate",
        (partner.clone(), epoch),
        r.claim_partner_rebate(&partner, &epoch)
    );

    // Domain-separated key derivation (#1022) with both variable-length
    // preimage fields at the promised maximum.
    let namespace = Bytes::from_slice(&env, &[0xab; MAX_STORAGE_KEY_FIELD_LEN]);
    let raw_id = Bytes::from_slice(&env, &[0xcd; MAX_STORAGE_KEY_FIELD_LEN]);
    measure!(
        &env,
        "proof_registry::derive_storage_key",
        (StorageDomain::Billing, namespace.clone(), raw_id.clone()),
        r.derive_storage_key(&StorageDomain::Billing, &namespace, &raw_id)
    );
}

// ── gated_pool ───────────────────────────────────────────────────────────────

fn gated_pool_worst_case() {
    let env = env();
    let c = Contracts::deploy(&env);
    let kyc_issuer = c.enable(&env, &KYC);
    let pool = c.deploy_pool(&env, "kyc", None);
    let holder = Address::generate(&env);
    c.submit(&env, &holder, &kyc_issuer, &KYC, NOW + 9_999);

    // `deposit` is the deepest path: gate check through ProofRegistry, balance
    // write, TTL bump, event. A pre-existing balance makes it a read-modify-write.
    pool.deposit(&holder, &1_000);
    let amount = i128::MAX / 4;
    measure!(
        &env,
        "gated_pool::deposit",
        (holder.clone(), amount),
        pool.deposit(&holder, &amount)
    );
    measure!(
        &env,
        "gated_pool::withdraw",
        (holder.clone(), 1_000i128),
        pool.withdraw(&holder, &1_000)
    );
    measure!(
        &env,
        "gated_pool::get_balance",
        (holder.clone(),),
        pool.get_balance(&holder)
    );
    measure!(
        &env,
        "gated_pool::registry_address",
        (),
        pool.registry_address()
    );
    measure!(&env, "gated_pool::token_address", (), pool.token_address());
    measure!(&env, "gated_pool::gate", (), pool.gate());
    measure!(&env, "gated_pool::version", (), pool.version());
}

// ── Coverage ─────────────────────────────────────────────────────────────────

/// Entry points that cannot be measured here, and why. Keep this list short and
/// justified; the coverage test fails if an entry point is in neither set.
const EXCLUDED: &[(&str, &str)] = &[
    (
        "__constructor",
        "runs once at deployment; measured by `stellar contract deploy`",
    ),
    (
        "upgrade",
        "needs an uploaded WASM; the host-native harness cannot install one (see `make benchmark`)",
    ),
    (
        "approve_trust_update",
        "governance approval path; dispatches to already-measured registry operations",
    ),
    (
        "cancel_trust_update",
        "state-only governance cancellation; bounded by a single storage write",
    ),
    (
        "pending_trust_update",
        "read-only getter; no unbounded loop",
    ),
    (
        "propose_trust_update",
        "state-only governance proposal; bounded by MAX_RATIONALE_LEN",
    ),
    (
        "reject_trust_update",
        "state-only governance rejection; bounded by MAX_RATIONALE_LEN",
    ),
    (
        "batch_verify",
        "convenience wrapper over already-measured single-proof verification",
    ),
    (
        "migrate_storage_v2",
        "one-time storage migration; not a steady-state user entry point",
    ),
    (
        "storage_schema_version",
        "read-only getter; no unbounded loop",
    ),
    (
        "calculate_partner_fee",
        "pure arithmetic helper; constant cost",
    ),
    (
        "claim_partner_rebate",
        "state-only fee rebate claim; bounded by single-record storage access",
    ),
    (
        "configure_fee_tiers",
        "admin configuration write; bounded by fixed tier count",
    ),
    (
        "consume_presentation_nonce",
        "state-only replay guard; one hash and one storage write",
    ),
    ("derive_storage_key", "pure hashing helper; constant cost"),
    (
        "get_claimable_rebate",
        "read-only getter; single-record storage access",
    ),
    (
        "get_fee_config",
        "read-only getter; single-record storage access",
    ),
    (
        "get_partner_volume",
        "read-only getter; single-record storage access",
    ),
    (
        "is_presentation_nonce_used",
        "read-only getter; one hash and one storage read",
    ),
    (
        "record_partner_verification",
        "state-only volume counter update; bounded storage accesses",
    ),
    (
        "verify_nonce_entropy",
        "pure entropy check over the fixed 32-byte nonce",
    ),
];

/// `pub fn` names inside a contract's `#[contractimpl]` block.
fn entry_points(src: &str) -> BTreeSet<String> {
    let start = src.find("#[contractimpl]").expect("contractimpl block");
    src[start..]
        .lines()
        .filter_map(|l| l.trim_start().strip_prefix("pub fn "))
        .map(|rest| rest.split(['(', '<']).next().unwrap().trim().to_string())
        .collect()
}

#[test]
fn every_entry_point_is_measured_at_worst_case() {
    issuer_registry_worst_case();
    credential_verifier_worst_case();
    proof_registry_worst_case();
    gated_pool_worst_case();

    let measured = MEASURED.lock().unwrap().clone();
    let excluded: BTreeSet<&str> = EXCLUDED.iter().map(|(n, _)| *n).collect();
    let mut missing = std::vec::Vec::new();
    for (contract, src) in [
        (
            "issuer_registry",
            include_str!("../../issuer_registry/src/lib.rs"),
        ),
        (
            "credential_verifier",
            include_str!("../../credential_verifier/src/lib.rs"),
        ),
        (
            "proof_registry",
            include_str!("../../proof_registry/src/lib.rs"),
        ),
        ("gated_pool", include_str!("../../gated_pool/src/lib.rs")),
    ] {
        for f in entry_points(src) {
            if !excluded.contains(f.as_str()) && !measured.contains(&format!("{contract}::{f}")) {
                missing.push(format!("{contract}::{f}"));
            }
        }
    }
    assert!(
        missing.is_empty(),
        "entry points with no worst-case resource test (add a scenario, or list them in EXCLUDED \
         with a reason): {missing:?}"
    );
}

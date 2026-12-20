// composite_policy
//
// Multi-credential joint boolean logic satisfaction circuit (issue #1029).
//
// Evaluates customizable AND / OR / NOT boolean evaluation trees over up to 4
// independent issuer-signed credential commitments in a single atomic proof
// (e.g. `KYC AND (Accredited Investor OR Institutional Partner)`), supporting
// heterogeneous issuers per credential slot and zero-knowledge disjunctions
// where the holder does not need to possess credentials for unsatisfied OR branches.
//
// Trust model:
//   1. Each credential slot marked `present[k] == true` MUST have a non-zero
//      salt, match `Poseidon2([values[k], salts[k]], 2) == commitments[k]`, and
//      carry a valid secp256k1 ECDSA signature from `(issuer_xs[k], issuer_ys[k])`.
//   2. Slots marked `present[k] == false` evaluate to Kleene `unknown`, so they
//      can NEVER satisfy a leaf predicate or a `NOT` negation; they can only be
//      bypassed when a sibling OR branch is proven `true` by presented credentials.
//   3. The boolean evaluation tree is passed in public post-order arrays so the
//      verifying contract / policy enforces the exact compliance formula and
//      trusted issuer public keys on-chain.

use dep::credential_lib;
use dep::credential_lib::boolean_tree::{
    assert_tree_satisfied, MAX_CREDENTIALS, MAX_NODES, TreeNode,
};
use dep::poseidon::poseidon2::Poseidon2;
use std::ecdsa_secp256k1::verify_signature;

// Compile-time valid secp256k1 (pubkey, signature, digest) tuple used ONLY as
// an inert placeholder for absent OR-branch slots (`present[k] == false`).
// Barretenberg's UltraHonk ECDSA gadget evaluates modular inversion on the
// witness inputs even under a false branch predicate; routing absent slots to
// a valid curve tuple prevents zero-inverse gate failures while `present[k]`
// keeps the slot in Kleene `unknown` state so it can never satisfy any leaf.
global INERT_PUB_X: [u8; 32] = [
    62, 72, 233, 139, 1, 120, 194, 91, 166, 62, 68, 43, 79, 232, 156, 91, 89, 165, 40, 83, 125,
    90, 232, 8, 228, 119, 17, 59, 196, 72, 32, 251,
];
global INERT_PUB_Y: [u8; 32] = [
    7, 217, 196, 88, 103, 117, 28, 168, 249, 234, 195, 188, 47, 23, 13, 0, 168, 88, 125, 213, 56,
    190, 32, 144, 120, 211, 244, 170, 55, 97, 227, 101,
];
global INERT_SIG: [u8; 64] = [
    20, 7, 71, 163, 135, 112, 16, 11, 188, 127, 254, 103, 80, 141, 6, 117, 124, 129, 131, 206, 217,
    152, 116, 118, 217, 50, 123, 134, 174, 247, 167, 38, 120, 197, 6, 179, 155, 221, 129, 53, 64,
    240, 255, 230, 90, 47, 79, 115, 195, 143, 190, 34, 255, 24, 8, 186, 130, 248, 193, 78, 30, 15,
    118, 136,
];
global INERT_MSG: [u8; 32] = [
    40, 149, 56, 202, 192, 230, 182, 176, 230, 0, 183, 211, 33, 136, 48, 96, 171, 0, 70, 133, 77,
    149, 160, 209, 165, 1, 193, 27, 197, 210, 73, 154,
];

fn build_nodes(
    node_types: [u8; MAX_NODES],
    node_lefts: [u32; MAX_NODES],
    node_rights: [u32; MAX_NODES],
    node_cred_indices: [u32; MAX_NODES],
    node_ops: [u8; MAX_NODES],
    node_thresholds: [u64; MAX_NODES],
    node_threshold_maxs: [u64; MAX_NODES],
) -> [TreeNode; MAX_NODES] {
    let mut nodes: [TreeNode; MAX_NODES] = [credential_lib::boolean_tree::unused_node(); MAX_NODES];
    for i in 0..MAX_NODES {
        nodes[i] = TreeNode {
            node_type: node_types[i],
            left: node_lefts[i],
            right: node_rights[i],
            cred_index: node_cred_indices[i],
            op: node_ops[i],
            threshold: node_thresholds[i],
            threshold_max: node_threshold_maxs[i],
        };
    }
    nodes
}

fn main(
    // --- private witnesses (per credential slot 0..MAX_CREDENTIALS) ----------
    values: [u64; MAX_CREDENTIALS],
    salts: [Field; MAX_CREDENTIALS],
    sigs: [[u8; 64]; MAX_CREDENTIALS],
    present: [bool; MAX_CREDENTIALS],
    // --- public credential bindings (multi-issuer capable) -----------------
    commitments: pub [Field; MAX_CREDENTIALS],
    issuer_xs: pub [[u8; 32]; MAX_CREDENTIALS],
    issuer_ys: pub [[u8; 32]; MAX_CREDENTIALS],
    // --- public boolean evaluation tree (post-order encoding) --------------
    node_types: pub [u8; MAX_NODES],
    node_lefts: pub [u32; MAX_NODES],
    node_rights: pub [u32; MAX_NODES],
    node_cred_indices: pub [u32; MAX_NODES],
    node_ops: pub [u8; MAX_NODES],
    node_thresholds: pub [u64; MAX_NODES],
    node_threshold_maxs: pub [u64; MAX_NODES],
    node_count: pub u32,
) {
    // Verify every presented credential's salt, Poseidon2 commitment, and
    // issuer secp256k1 ECDSA signature in-circuit. Absent OR-branch slots route
    // through the inert valid secp256k1 tuple so UltraHonk never divides by zero.
    for k in 0..MAX_CREDENTIALS {
        let is_present = present[k];
        let eff_x = if is_present { issuer_xs[k] } else { INERT_PUB_X };
        let eff_y = if is_present { issuer_ys[k] } else { INERT_PUB_Y };
        let eff_sig = if is_present { sigs[k] } else { INERT_SIG };
        let eff_z: [u8; 32] = if is_present {
            commitments[k].to_be_bytes()
        } else {
            INERT_MSG
        };
        let sig_ok = verify_signature(eff_x, eff_y, eff_sig, eff_z);
        if is_present {
            assert(salts[k] != 0);
            assert(Poseidon2::hash([values[k] as Field, salts[k]], 2) == commitments[k]);
            assert(sig_ok);
        }
    }

    // Reconstruct the post-order boolean tree and assert policy satisfaction.
    let nodes = build_nodes(
        node_types,
        node_lefts,
        node_rights,
        node_cred_indices,
        node_ops,
        node_thresholds,
        node_threshold_maxs,
    );
    assert_tree_satisfied(values, present, nodes, node_count);
}

// --- Tests ---------------------------------------------------------------
// Run: nargo test --package composite_policy

global ZERO_SIGS: [[u8; 64]; MAX_CREDENTIALS] = [[0; 64]; MAX_CREDENTIALS];
global ZERO_KEYS: [[u8; 32]; MAX_CREDENTIALS] = [[0; 32]; MAX_CREDENTIALS];

fn sample_policy_arrays() -> (
    [u8; MAX_NODES],
    [u32; MAX_NODES],
    [u32; MAX_NODES],
    [u32; MAX_NODES],
    [u8; MAX_NODES],
    [u64; MAX_NODES],
    [u64; MAX_NODES],
    u32,
) {
    // KYC (slot 0 present) AND (Accredited (slot 1 >= 1_000_000) OR Institutional (slot 2 == 1))
    let mut types: [u8; MAX_NODES] = [0; MAX_NODES];
    let mut lefts: [u32; MAX_NODES] = [0; MAX_NODES];
    let mut rights: [u32; MAX_NODES] = [0; MAX_NODES];
    let mut creds: [u32; MAX_NODES] = [0; MAX_NODES];
    let mut ops: [u8; MAX_NODES] = [0; MAX_NODES];
    let mut thresholds: [u64; MAX_NODES] = [0; MAX_NODES];
    let mut maxs: [u64; MAX_NODES] = [0; MAX_NODES];

    // 0: LEAF(slot=0, PRESENT)
    types[0] = credential_lib::boolean_tree::NODE_LEAF;
    creds[0] = 0;
    ops[0] = credential_lib::boolean_tree::OP_PRESENT;

    // 1: LEAF(slot=1, GE 1_000_000)
    types[1] = credential_lib::boolean_tree::NODE_LEAF;
    creds[1] = 1;
    ops[1] = credential_lib::boolean_tree::OP_GE;
    thresholds[1] = 1000000;

    // 2: LEAF(slot=2, EQ 1)
    types[2] = credential_lib::boolean_tree::NODE_LEAF;
    creds[2] = 2;
    ops[2] = credential_lib::boolean_tree::OP_EQ;
    thresholds[2] = 1;

    // 3: OR(1, 2)
    types[3] = credential_lib::boolean_tree::NODE_OR;
    lefts[3] = 1;
    rights[3] = 2;

    // 4: AND(0, 3)
    types[4] = credential_lib::boolean_tree::NODE_AND;
    lefts[4] = 0;
    rights[4] = 3;

    (types, lefts, rights, creds, ops, thresholds, maxs, 5)
}

#[test(should_fail)]
fn test_zero_salt_rejected_for_present_credential() {
    let (types, lefts, rights, creds, ops, thresholds, maxs, count) = sample_policy_arrays();
    main(
        [42, 1500000, 0, 0],
        [0, 99, 0, 0], // slot 0 has salt == 0
        ZERO_SIGS,
        [true, true, false, false],
        [0; 4],
        ZERO_KEYS,
        ZERO_KEYS,
        types,
        lefts,
        rights,
        creds,
        ops,
        thresholds,
        maxs,
        count,
    );
}

#[test(should_fail)]
fn test_wrong_commitment_rejected_for_present_credential() {
    let (types, lefts, rights, creds, ops, thresholds, maxs, count) = sample_policy_arrays();
    let real_c0 = Poseidon2::hash([42, 7], 2);
    main(
        [42, 1500000, 0, 0],
        [7, 99, 0, 0],
        ZERO_SIGS,
        [true, true, false, false],
        [real_c0, 0x1, 0, 0], // slot 1 commitment is wrong
        ZERO_KEYS,
        ZERO_KEYS,
        types,
        lefts,
        rights,
        creds,
        ops,
        thresholds,
        maxs,
        count,
    );
}

#[test(should_fail)]
fn test_no_credentials_presented_fails_policy() {
    let (types, lefts, rights, creds, ops, thresholds, maxs, count) = sample_policy_arrays();
    main(
        [42, 1500000, 1, 0],
        [7, 99, 11, 0],
        ZERO_SIGS,
        [false, false, false, false],
        [0; 4],
        ZERO_KEYS,
        ZERO_KEYS,
        types,
        lefts,
        rights,
        creds,
        ops,
        thresholds,
        maxs,
        count,
    );
}

#[test]
fn test_tree_evaluation_kyc_and_accredited_or_institutional() {
    let (types, lefts, rights, creds, ops, thresholds, maxs, count) = sample_policy_arrays();
    let nodes = build_nodes(types, lefts, rights, creds, ops, thresholds, maxs);

    // KYC + Accredited (Institutional absent)
    assert_tree_satisfied([42, 1500000, 0, 0], [true, true, false, false], nodes, count);
    // KYC + Institutional (Accredited absent)
    assert_tree_satisfied([42, 0, 1, 0], [true, false, true, false], nodes, count);
}

#[test(should_fail)]
fn test_tree_evaluation_rejects_missing_kyc() {
    let (types, lefts, rights, creds, ops, thresholds, maxs, count) = sample_policy_arrays();
    let nodes = build_nodes(types, lefts, rights, creds, ops, thresholds, maxs);
    assert_tree_satisfied([0, 1500000, 1, 0], [false, true, true, false], nodes, count);
}

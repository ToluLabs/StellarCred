// jurisdiction_merkle
//
// Proves that a holder's issuer-attested geographic jurisdiction (ISO 3166-1
// numeric country code) belongs to an allowed jurisdiction set committed by a
// public Merkle root -- proving non-membership in any restricted/sanctioned
// jurisdiction without disclosing the holder's exact country, region, or
// physical address (Issue #1028).
//
// Public inputs (in order): commitment, issuer_x, issuer_y, allowed_root
// Private inputs: country_code, salt, sig, path, indices
//
// Privacy & soundness guarantees:
//   1. `country_code`, `salt`, `sig`, `path`, and `indices` are all private
//      witnesses. Neither the country code nor its leaf position appears in
//      public inputs or on-chain state.
//   2. `credential_lib::assert_committed_and_signed` binds `country_code` to
//      an issuer-signed Poseidon2([country_code, salt], 2) commitment.
//   3. `country_code` is strictly constrained to valid ISO 3166-1 numeric
//      codes (1..=999), rejecting 0 (padding sentinel) and out-of-range values.
//   4. Leaf hashes use an explicit domain separator (`JURISDICTION_LEAF_DOMAIN`)
//      so jurisdiction leaves are algebraically distinct from credential
//      commitments and generic set_membership leaves.
//   5. The Merkle tree depth is fixed at compile time (DEPTH = 8 -> 256 leaves),
//      covering all ~249 ISO 3166-1 numeric country codes while forcing every
//      proof to evaluate all 8 levels branchlessly.

use dep::credential_lib;
use dep::poseidon::poseidon2::Poseidon2;

// Compile-time Merkle tree depth: 2^8 = 256 leaves covers all ISO 3166-1 codes.
global DEPTH: u32 = 8;

// Upper bound for valid ISO 3166-1 numeric codes (001..=999; 0 is padding).
global MAX_ISO_COUNTRY_CODE: u64 = 999;

// Domain separation tag: ASCII "JURISDICTION" (0x4a5552495344494354494f4e).
// Separates jurisdiction allowlist leaves from generic set_membership leaves
// and issuer credential commitments.
global JURISDICTION_LEAF_DOMAIN: Field = 0x4a5552495344494354494f4e;

// Compute the domain-separated leaf hash for an ISO 3166-1 numeric country code.
pub fn jurisdiction_leaf(country_code: u64) -> Field {
    Poseidon2::hash([JURISDICTION_LEAF_DOMAIN, country_code as Field], 2)
}

// Compute the Merkle root of an allowed-jurisdiction tree from a private
// country code and its Merkle inclusion path.
pub fn compute_jurisdiction_root(
    country_code: u64,
    path: [Field; DEPTH],
    indices: [u1; DEPTH],
) -> Field {
    // Reject empty/unset padding sentinel (0) and out-of-range codes (> 999).
    assert(country_code != 0);
    assert(country_code <= MAX_ISO_COUNTRY_CODE);

    let mut current: Field = jurisdiction_leaf(country_code);

    for i in 0..DEPTH {
        let sibling = path[i];
        let index = indices[i] as Field;
        // Branchless left/right ordering:
        //   index == 0 -> current is left child, sibling is right child
        //   index == 1 -> sibling is left child, current is right child
        let left = index * sibling + (1 - index) * current;
        let right = index * current + (1 - index) * sibling;
        current = Poseidon2::hash([left, right], 2);
    }

    current
}

fn main(
    // --- private inputs ------------------------------------------------------
    country_code: u64,
    salt: Field,
    sig: [u8; 64],
    path: [Field; DEPTH],
    indices: [u1; DEPTH],
    // --- public inputs -------------------------------------------------------
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    allowed_root: pub Field,
) {
    // 1. Constrain country_code to valid non-zero ISO 3166-1 numeric range.
    assert(country_code != 0);
    assert(country_code <= MAX_ISO_COUNTRY_CODE);

    // 2. Bind private country_code to the issuer-signed commitment in-circuit.
    credential_lib::assert_committed_and_signed(
        country_code as Field,
        salt,
        sig,
        commitment,
        issuer_x,
        issuer_y,
    );

    // 3. Prove membership in the allowed jurisdiction Merkle tree without
    //    revealing country_code or its tree position.
    let computed_root = compute_jurisdiction_root(country_code, path, indices);
    assert(computed_root == allowed_root);
}

// --- Tests -------------------------------------------------------------------
// Run: nargo test --package jurisdiction_merkle

global JM_ZERO_SIG: [u8; 64] = [0; 64];
global JM_ZERO_X: [u8; 32] = [0; 32];
global JM_ZERO_Y: [u8; 32] = [0; 32];

fn test_node(l: Field, r: Field) -> Field {
    Poseidon2::hash([l, r], 2)
}

fn test_zero_leaf() -> Field {
    jurisdiction_leaf(0)
}

fn test_zero_subtree(height: u32) -> Field {
    let mut h = test_zero_leaf();
    for _i in 0..height {
        h = test_node(h, h);
    }
    h
}

// Allowed jurisdiction set for tests:
//   index 0: 276 (Germany)
//   index 1: 566 (Nigeria)
//   index 2: 392 (Japan)
//   index 3: 124 (Canada)
// Restricted jurisdictions (NOT in tree): 408 (KP), 364 (IR), 760 (SY), 840 (US)
fn allowed_test_root() -> Field {
    let l0 = jurisdiction_leaf(276);
    let l1 = jurisdiction_leaf(566);
    let l2 = jurisdiction_leaf(392);
    let l3 = jurisdiction_leaf(124);
    let zero = test_zero_leaf();

    let n00 = test_node(l0, l1);
    let n01 = test_node(l2, l3);
    let n02 = test_node(zero, zero);
    let n03 = test_node(zero, zero);

    let n10 = test_node(n00, n01);
    let n11 = test_node(n02, n03);

    let mut current = test_node(n10, n11);
    for h in 3..8 {
        current = test_node(current, test_zero_subtree(h));
    }
    current
}

fn path_for_leaf_0() -> [Field; DEPTH] {
    let l1 = jurisdiction_leaf(566);
    let l2 = jurisdiction_leaf(392);
    let l3 = jurisdiction_leaf(124);
    let zero = test_zero_leaf();

    let n01 = test_node(l2, l3);
    let n02 = test_node(zero, zero);
    let n03 = test_node(zero, zero);
    let n11 = test_node(n02, n03);

    let mut path: [Field; DEPTH] = [0; DEPTH];
    path[0] = l1;
    path[1] = n01;
    path[2] = n11;
    for h in 3..8 {
        path[h] = test_zero_subtree(h);
    }
    path
}

fn path_for_leaf_3() -> [Field; DEPTH] {
    let l0 = jurisdiction_leaf(276);
    let l1 = jurisdiction_leaf(566);
    let l2 = jurisdiction_leaf(392);
    let zero = test_zero_leaf();

    let n00 = test_node(l0, l1);
    let n02 = test_node(zero, zero);
    let n03 = test_node(zero, zero);
    let n11 = test_node(n02, n03);

    let mut path: [Field; DEPTH] = [0; DEPTH];
    path[0] = l2;
    path[1] = n00;
    path[2] = n11;
    for h in 3..8 {
        path[h] = test_zero_subtree(h);
    }
    path
}

#[test]
fn test_allowed_jurisdiction_index_0_verifies() {
    let path = path_for_leaf_0();
    let indices: [u1; DEPTH] = [0, 0, 0, 0, 0, 0, 0, 0];
    let root = compute_jurisdiction_root(276, path, indices);
    assert(root == allowed_test_root());
}

#[test]
fn test_allowed_jurisdiction_index_3_verifies() {
    // Leaf 3 has binary position 00000011 -> right at level 0 and level 1.
    let path = path_for_leaf_3();
    let indices: [u1; DEPTH] = [1, 1, 0, 0, 0, 0, 0, 0];
    let root = compute_jurisdiction_root(124, path, indices);
    assert(root == allowed_test_root());
}

#[test]
fn test_domain_separation_prevents_generic_leaf_collision() {
    let domain_leaf = jurisdiction_leaf(276);
    let generic_leaf = Poseidon2::hash([276 as Field], 1);
    assert(domain_leaf != generic_leaf);
}

#[test(should_fail)]
fn test_restricted_jurisdiction_rejected() {
    // 408 (North Korea) is excluded from the allowed jurisdiction tree.
    let path = path_for_leaf_0();
    let indices: [u1; DEPTH] = [0, 0, 0, 0, 0, 0, 0, 0];
    let root = compute_jurisdiction_root(408, path, indices);
    assert(root == allowed_test_root());
}

#[test(should_fail)]
fn test_zero_padding_country_code_rejected() {
    // Even though empty tree slots contain jurisdiction_leaf(0), code 0 must
    // always be rejected so a prover cannot forge membership using padding.
    let path = path_for_leaf_0();
    let indices: [u1; DEPTH] = [0, 0, 0, 0, 0, 0, 0, 0];
    let _ = compute_jurisdiction_root(0, path, indices);
}

#[test(should_fail)]
fn test_out_of_range_country_code_rejected() {
    let path = path_for_leaf_0();
    let indices: [u1; DEPTH] = [0, 0, 0, 0, 0, 0, 0, 0];
    let _ = compute_jurisdiction_root(1000, path, indices);
}

#[test(should_fail)]
fn test_tampered_sibling_hash_rejected() {
    let mut path = path_for_leaf_0();
    path[0] = path[0] + 1;
    let indices: [u1; DEPTH] = [0, 0, 0, 0, 0, 0, 0, 0];
    let root = compute_jurisdiction_root(276, path, indices);
    assert(root == allowed_test_root());
}

#[test(should_fail)]
fn test_flipped_index_bit_rejected() {
    let path = path_for_leaf_0();
    let indices: [u1; DEPTH] = [1, 0, 0, 0, 0, 0, 0, 0];
    let root = compute_jurisdiction_root(276, path, indices);
    assert(root == allowed_test_root());
}

#[test(should_fail)]
fn test_wrong_commitment_rejected_in_main() {
    let path = path_for_leaf_0();
    let indices: [u1; DEPTH] = [0, 0, 0, 0, 0, 0, 0, 0];
    let root = allowed_test_root();
    main(
        276,
        0x1234,
        JM_ZERO_SIG,
        path,
        indices,
        0xdeadbeef,
        JM_ZERO_X,
        JM_ZERO_Y,
        root,
    );
}

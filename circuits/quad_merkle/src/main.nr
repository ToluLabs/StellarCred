// quad_merkle
//
// Optimized 4-ary (quad-tree) Merkle membership verification circuit using
// width-4 Poseidon2 Davies-Meyer compression and precomputed level-domain
// round constant offsets (Issue #1031).
//
// Performance rationale vs standard binary 2-to-1 Merkle verification:
//   - A 256-leaf binary Merkle tree (circuits/set_membership) has DEPTH = 8
//     and invokes 1 leaf hash + 8 internal Poseidon2 permutations = 9 calls.
//   - A 256-leaf 4-ary (quad) Merkle tree has QUAD_DEPTH = 4 (4^4 = 256) and
//     uses 4-to-1 Poseidon2 compression (`poseidon2_permutation` with width
//     t = 4 and Davies-Meyer feedforward) so each internal node compresses 4
//     children in a SINGLE Poseidon2 permutation instead of 2 binary levels.
//   - Total Poseidon2 permutations drop from 9 -> 5 (44.4% reduction; 50%
//     fewer internal-node permutations), cutting total Merkle verification
//     constraints by > 40% while preserving full 256-leaf set capacity.
//   - Precomputed per-level round-constant offsets (`LEVEL_DOMAIN_RC`) inject
//     level domain separation directly into the initial permutation state at
//     zero extra permutation cost.
//
// Public inputs (in order): commitment, issuer_x, issuer_y, merkle_root
// Private inputs: value, salt, sig, siblings, path_bits

use dep::credential_lib;
use dep::poseidon::poseidon2::Poseidon2;
use std::hash::poseidon2_permutation;

// Compile-time 4-ary depth: 4^4 = 256 leaves (matches set_membership capacity).
global QUAD_DEPTH: u32 = 4;

// Precomputed per-level domain-separation round-constant offsets:
// ASCII "QUAD_L0" .. "QUAD_L3". Injected into state[0] before permutation and
// preserved in the Davies-Meyer feedforward to prevent cross-level collisions
// without incurring an additional Poseidon2 absorption round.
global LEVEL_DOMAIN_RC: [Field; QUAD_DEPTH] = [
    0x515541445f4c30,
    0x515541445f4c31,
    0x515541445f4c32,
    0x515541445f4c33,
];

// Leaf hash (domain-separated from 4-ary compression via Poseidon2 sponge IV).
pub fn quad_leaf(value: Field) -> Field {
    Poseidon2::hash([value], 1)
}

// 4-to-1 Poseidon2 Davies-Meyer compression with level-domain round constant:
//   s0 = children[0] + LEVEL_DOMAIN_RC[level]
//   out = poseidon2_permutation([s0, children[1], children[2], children[3]], 4)
//   result = out[0] + s0
// Uses exactly ONE t=4 Poseidon2 permutation to compress all 4 children.
pub fn compress_quad(children: [Field; 4], level: u32) -> Field {
    let s0 = children[0] + LEVEL_DOMAIN_RC[level];
    let state: [Field; 4] = [s0, children[1], children[2], children[3]];
    let permuted = poseidon2_permutation(state, 4);
    permuted[0] + s0
}

// Constraint-minimal branchless 4-way child multiplexer.
// Inserts `current` at slot `pos = b0 + 2 * b1` (in 0..=3) while preserving
// the relative order of the 3 sibling hashes `siblings = [s0, s1, s2]`.
// Uses only 7 field multiplications total (1 for one-hot selectors + 6 for routing):
//   pos = 0 (0,0) -> [current, s0, s1, s2]
//   pos = 1 (1,0) -> [s0, current, s1, s2]
//   pos = 2 (0,1) -> [s0, s1, current, s2]
//   pos = 3 (1,1) -> [s0, s1, s2, current]
pub fn route_quad_children(
    current: Field,
    siblings: [Field; 3],
    b0: u1,
    b1: u1,
) -> [Field; 4] {
    let f0 = b0 as Field;
    let f1 = b1 as Field;

    let is_3 = f0 * f1;
    let is_2 = f1 - is_3;
    let is_1 = f0 - is_3;
    let is_0 = 1 - f0 - f1 + is_3;

    let s0 = siblings[0];
    let s1 = siblings[1];
    let s2 = siblings[2];

    let c0 = s0 + is_0 * (current - s0);
    let c1 = s1 + is_0 * (s0 - s1) + is_1 * (current - s1);
    let c2 = s1 + is_2 * (current - s1) + is_3 * (s2 - s1);
    let c3 = s2 + is_3 * (current - s2);

    [c0, c1, c2, c3]
}

// Recompute the 4-ary Merkle root from a leaf value, 3 siblings per level,
// and 2-bit child slot indices per level.
pub fn compute_quad_root(
    value: u64,
    siblings: [[Field; 3]; QUAD_DEPTH],
    path_bits: [[u1; 2]; QUAD_DEPTH],
) -> Field {
    let mut current: Field = quad_leaf(value as Field);

    for level in 0..QUAD_DEPTH {
        let children = route_quad_children(
            current,
            siblings[level],
            path_bits[level][0],
            path_bits[level][1],
        );
        current = compress_quad(children, level);
    }

    current
}

fn main(
    // --- private inputs ------------------------------------------------------
    value: u64,
    salt: Field,
    sig: [u8; 64],
    siblings: [[Field; 3]; QUAD_DEPTH],
    path_bits: [[u1; 2]; QUAD_DEPTH],
    // --- public inputs -------------------------------------------------------
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    merkle_root: pub Field,
) {
    // 1. Bind private `value` to the issuer-signed commitment.
    credential_lib::assert_committed_and_signed(
        value as Field,
        salt,
        sig,
        commitment,
        issuer_x,
        issuer_y,
    );

    // 2. Verify 4-ary Merkle inclusion in QUAD_DEPTH (4) Poseidon2 compressions.
    let computed_root = compute_quad_root(value, siblings, path_bits);
    assert(computed_root == merkle_root);
}

// --- Tests -------------------------------------------------------------------
// Run: nargo test --package quad_merkle

global QM_ZERO_SIG: [u8; 64] = [0; 64];
global QM_ZERO_X: [u8; 32] = [0; 32];
global QM_ZERO_Y: [u8; 32] = [0; 32];

fn zero_quad_subtree(height: u32) -> Field {
    let mut h = quad_leaf(0);
    for level in 0..height {
        h = compress_quad([h, h, h, h], level);
    }
    h
}

// Build a 4-leaf quad-tree (leaves 0..3 = 840, 276, 566, 356; rest zero_leaf)
// padded to QUAD_DEPTH = 4 (256 total leaves).
fn quad_test_root() -> Field {
    let l0 = quad_leaf(840);
    let l1 = quad_leaf(276);
    let l2 = quad_leaf(566);
    let l3 = quad_leaf(356);

    let mut current = compress_quad([l0, l1, l2, l3], 0);
    for level in 1..QUAD_DEPTH {
        let z = zero_quad_subtree(level);
        current = compress_quad([current, z, z, z], level);
    }
    current
}

fn siblings_for_first_group(s0: Field, s1: Field, s2: Field) -> [[Field; 3]; QUAD_DEPTH] {
    let z1 = zero_quad_subtree(1);
    let z2 = zero_quad_subtree(2);
    let z3 = zero_quad_subtree(3);
    [
        [s0, s1, s2],
        [z1, z1, z1],
        [z2, z2, z2],
        [z3, z3, z3],
    ]
}

#[test]
fn test_route_quad_children_all_four_slots() {
    let cur: Field = 10;
    let sibs: [Field; 3] = [20, 30, 40];

    assert(route_quad_children(cur, sibs, 0, 0) == [10, 20, 30, 40]);
    assert(route_quad_children(cur, sibs, 1, 0) == [20, 10, 30, 40]);
    assert(route_quad_children(cur, sibs, 0, 1) == [20, 30, 10, 40]);
    assert(route_quad_children(cur, sibs, 1, 1) == [20, 30, 40, 10]);
}

#[test]
fn test_quad_merkle_verifies_all_four_child_positions() {
    let l0 = quad_leaf(840);
    let l1 = quad_leaf(276);
    let l2 = quad_leaf(566);
    let l3 = quad_leaf(356);
    let root = quad_test_root();

    // Slot 0 (0, 0) -> value 840
    let sibs_0 = siblings_for_first_group(l1, l2, l3);
    let bits_0: [[u1; 2]; QUAD_DEPTH] = [[0, 0], [0, 0], [0, 0], [0, 0]];
    assert(compute_quad_root(840, sibs_0, bits_0) == root);

    // Slot 1 (1, 0) -> value 276
    let sibs_1 = siblings_for_first_group(l0, l2, l3);
    let bits_1: [[u1; 2]; QUAD_DEPTH] = [[1, 0], [0, 0], [0, 0], [0, 0]];
    assert(compute_quad_root(276, sibs_1, bits_1) == root);

    // Slot 2 (0, 1) -> value 566
    let sibs_2 = siblings_for_first_group(l0, l1, l3);
    let bits_2: [[u1; 2]; QUAD_DEPTH] = [[0, 1], [0, 0], [0, 0], [0, 0]];
    assert(compute_quad_root(566, sibs_2, bits_2) == root);

    // Slot 3 (1, 1) -> value 356
    let sibs_3 = siblings_for_first_group(l0, l1, l2);
    let bits_3: [[u1; 2]; QUAD_DEPTH] = [[1, 1], [0, 0], [0, 0], [0, 0]];
    assert(compute_quad_root(356, sibs_3, bits_3) == root);
}

#[test]
fn test_level_domain_constants_prevent_cross_level_collisions() {
    let children: [Field; 4] = [1, 2, 3, 4];
    let h0 = compress_quad(children, 0);
    let h1 = compress_quad(children, 1);
    let h2 = compress_quad(children, 2);
    let h3 = compress_quad(children, 3);
    assert(h0 != h1);
    assert(h1 != h2);
    assert(h2 != h3);
    assert(h0 != h3);
}

#[test(should_fail)]
fn test_quad_merkle_rejects_non_member() {
    let sibs = siblings_for_first_group(quad_leaf(276), quad_leaf(566), quad_leaf(356));
    let bits: [[u1; 2]; QUAD_DEPTH] = [[0, 0], [0, 0], [0, 0], [0, 0]];
    let computed = compute_quad_root(999, sibs, bits);
    assert(computed == quad_test_root());
}

#[test(should_fail)]
fn test_quad_merkle_rejects_tampered_sibling() {
    let mut sibs = siblings_for_first_group(quad_leaf(276), quad_leaf(566), quad_leaf(356));
    sibs[0][1] = sibs[0][1] + 1;
    let bits: [[u1; 2]; QUAD_DEPTH] = [[0, 0], [0, 0], [0, 0], [0, 0]];
    let computed = compute_quad_root(840, sibs, bits);
    assert(computed == quad_test_root());
}

#[test(should_fail)]
fn test_quad_merkle_rejects_flipped_path_bit() {
    let sibs = siblings_for_first_group(quad_leaf(276), quad_leaf(566), quad_leaf(356));
    let bits: [[u1; 2]; QUAD_DEPTH] = [[1, 0], [0, 0], [0, 0], [0, 0]];
    let computed = compute_quad_root(840, sibs, bits);
    assert(computed == quad_test_root());
}

#[test(should_fail)]
fn test_quad_merkle_rejects_wrong_commitment_in_main() {
    let sibs = siblings_for_first_group(quad_leaf(276), quad_leaf(566), quad_leaf(356));
    let bits: [[u1; 2]; QUAD_DEPTH] = [[0, 0], [0, 0], [0, 0], [0, 0]];
    main(
        840,
        0x1234,
        QM_ZERO_SIG,
        sibs,
        bits,
        0xdeadbeef,
        QM_ZERO_X,
        QM_ZERO_Y,
        quad_test_root(),
    );
}

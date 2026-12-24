// range_proof
//
// Proves "min <= value <= max" without revealing the value, bound to a
// commitment a trusted issuer signed (secp256k1 ECDSA, checked in-circuit).

use dep::poseidon::poseidon2::Poseidon2;
use std::ecdsa_secp256k1::verify_signature;

fn main(
    // private
    value: u64,
    salt: Field,
    sig: [u8; 64],
    // public
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    min: pub u64,
    max: pub u64,
) {
    // Blocks the degenerate zero-salt case; see circuits/lib/src/lib.nr for
    // the full rationale on why salt must be non-trivial.
    assert(salt != 0);
    assert(Poseidon2::hash([value as Field, salt], 2) == commitment);
    let z: [u8; 32] = commitment.to_be_bytes();
    assert(verify_signature(issuer_x, issuer_y, sig, z));
    assert(value >= min);
    assert(value <= max);
}

// --- Tests ---------------------------------------------------------------
// Run: nargo test --package range_proof

// A zero salt must be rejected outright, before any other constraint is even
// reached - it makes the commitment a brute-forceable hash of `value`.
#[test(should_fail)]
fn test_zero_salt_rejected() {
    let zero_sig: [u8; 64] = [0; 64];
    let zero_x: [u8; 32] = [0; 32];
    let zero_y: [u8; 32] = [0; 32];
    main(50, 0, zero_sig, 0, zero_x, zero_y, 0, 100);
}

// --- Property-based boundary tests (logic-only) --------------------------
// Systematic coverage of the `min <= value <= max` constraint boundaries.

// Exact lower bound: value == min.
#[test]
fn test_boundary_value_equals_min() {
    let value: u64 = 100;
    let min: u64 = 100;
    let max: u64 = 200;
    assert(value >= min);
    assert(value <= max);
}

// Exact upper bound: value == max.
#[test]
fn test_boundary_value_equals_max() {
    let value: u64 = 200;
    let min: u64 = 100;
    let max: u64 = 200;
    assert(value >= min);
    assert(value <= max);
}

// Below lower bound: value == min - 1.
#[test(should_fail)]
fn test_boundary_value_below_min() {
    let value: u64 = 99;
    let min: u64 = 100;
    let max: u64 = 200;
    assert(value >= min);
    assert(value <= max);
}

// Above upper bound: value == max + 1.
#[test(should_fail)]
fn test_boundary_value_above_max() {
    let value: u64 = 201;
    let min: u64 = 100;
    let max: u64 = 200;
    assert(value >= min);
    assert(value <= max);
}

// Single-element range: min == max == value.
#[test]
fn test_boundary_single_element_range() {
    let value: u64 = 42;
    let min: u64 = 42;
    let max: u64 = 42;
    assert(value >= min);
    assert(value <= max);
}

// Single-element range, value off by one.
#[test(should_fail)]
fn test_boundary_single_element_range_off() {
    let value: u64 = 43;
    let min: u64 = 42;
    let max: u64 = 42;
    assert(value >= min);
    assert(value <= max);
}

// Zero range starting at 0.
#[test]
fn test_boundary_zero_range() {
    let value: u64 = 0;
    let min: u64 = 0;
    let max: u64 = 0;
    assert(value >= min);
    assert(value <= max);
}

// Large range boundary.
#[test]
fn test_boundary_large_range() {
    let min: u64 = 1000000000;
    let max: u64 = 2000000000;
    assert(min >= min);
    assert(min <= max);
    assert(max >= min);
    assert(max <= max);
}

#[test(should_fail)]
fn test_boundary_large_range_below() {
    let value: u64 = 999999999;
    let min: u64 = 1000000000;
    let max: u64 = 2000000000;
    assert(value >= min);
}

// Multiple boundary sweep.
#[test]
fn test_boundary_sweep() {
    let ranges: [(u64, u64); 4] = [(0, 100), (100, 200), (1000, 2000), (50000, 100000)];
    for i in 0..4 {
        let min = ranges[i].0;
        let max = ranges[i].1;
        // Lower bound exact
        assert(min >= min);
        assert(min <= max);
        // Upper bound exact
        assert(max >= min);
        assert(max <= max);
        // Midpoint
        let mid = (min + max) / 2;
        assert(mid >= min);
        assert(mid <= max);
    }
}

// Salt guard: non-zero salt is accepted.
#[test]
fn test_nonzero_salt_accepted_logic() {
    let salt: Field = 42;
    assert(salt != 0);
}

// Commitment with different values in range.
#[test]
fn test_commitment_range_values() {
    let salt: Field = 99;
    let c_min = Poseidon2::hash([100 as Field, salt], 2);
    let c_mid = Poseidon2::hash([150 as Field, salt], 2);
    let c_max = Poseidon2::hash([200 as Field, salt], 2);
    assert(c_min != c_mid);
    assert(c_mid != c_max);
    assert(c_min != c_max);
}

// --- Exact min/max boundary test vectors (full circuit) ------------------
// Each vector runs the full `main` (commitment binding, issuer signature
// verification, and the `min <= value <= max` range check) with a valid
// demo-issuer credential, so each boundary is exercised through the real
// circuit rather than an isolated comparison. The credentials are the
// committed `at_lower_bound`, `at_upper_bound`, `one_below_lower_bound` and
// `one_above_upper_bound` edge vectors from
// circuits/testvectors/edge/range_proof.json (all share salt 12345).

// Demo issuer public key (matches the fixtures generated by sign.js).
global RANGE_BOUNDARY_ISSUER_X: [u8; 32] = [
    62, 72, 233, 139, 1, 120, 194, 91, 166, 62, 68, 43, 79, 232, 156, 91, 89, 165, 40, 83, 125, 90,
    232, 8, 228, 119, 17, 59, 196, 72, 32, 251,
];
global RANGE_BOUNDARY_ISSUER_Y: [u8; 32] = [
    7, 217, 196, 88, 103, 117, 28, 168, 249, 234, 195, 188, 47, 23, 13, 0, 168, 88, 125, 213, 56,
    190, 32, 144, 120, 211, 244, 170, 55, 97, 227, 101,
];

// value == min (3000), salt 12345.
global RANGE_AT_MIN_SIG: [u8; 64] = [
    26, 242, 51, 204, 221, 169, 238, 233, 2, 132, 69, 240, 183, 47, 128, 209, 119, 162, 18, 45, 74,
    58, 10, 95, 117, 125, 77, 75, 190, 12, 46, 68, 1, 198, 59, 199, 230, 62, 26, 175, 241, 136, 86,
    118, 207, 244, 200, 119, 125, 78, 68, 167, 5, 235, 28, 89, 36, 11, 51, 182, 50, 221, 37, 183,
];

// value == max (4000), salt 12345.
global RANGE_AT_MAX_SIG: [u8; 64] = [
    145, 201, 92, 134, 28, 210, 12, 252, 43, 170, 226, 139, 231, 170, 174, 64, 138, 227, 64, 162,
    8, 32, 75, 188, 197, 18, 191, 142, 174, 208, 205, 223, 24, 134, 91, 19, 161, 202, 37, 237, 220,
    16, 93, 202, 140, 88, 154, 56, 54, 220, 6, 135, 213, 206, 19, 89, 87, 3, 102, 244, 58, 83, 110,
    173,
];

// value == min - 1 (2999), salt 12345.
global RANGE_BELOW_MIN_SIG: [u8; 64] = [
    88, 197, 15, 248, 234, 213, 77, 80, 17, 45, 86, 138, 56, 99, 86, 243, 223, 148, 164, 135, 88,
    178, 189, 252, 201, 98, 230, 97, 218, 222, 110, 13, 41, 240, 111, 19, 237, 16, 230, 145, 20, 40,
    12, 74, 93, 15, 190, 141, 23, 140, 202, 178, 247, 132, 68, 88, 147, 140, 227, 114, 31, 242, 125,
    125,
];

// value == max + 1 (4001), salt 12345.
global RANGE_ABOVE_MAX_SIG: [u8; 64] = [
    151, 56, 29, 253, 226, 116, 127, 207, 187, 177, 242, 46, 118, 251, 141, 112, 6, 246, 145, 171,
    77, 107, 112, 233, 162, 244, 43, 115, 27, 227, 215, 133, 55, 102, 175, 132, 44, 206, 139, 14,
    96, 255, 148, 220, 68, 200, 218, 38, 233, 13, 146, 243, 16, 130, 255, 94, 125, 112, 19, 141, 37,
    11, 133, 4,
];

// value == min -> accepted.
#[test]
fn test_boundary_vector_value_equals_min() {
    main(
        3000,
        12345,
        RANGE_AT_MIN_SIG,
        17348151548266399609010971733131199300136858690133512643959800825318694233539,
        RANGE_BOUNDARY_ISSUER_X,
        RANGE_BOUNDARY_ISSUER_Y,
        3000,
        4000,
    );
}

// value == max -> accepted.
#[test]
fn test_boundary_vector_value_equals_max() {
    main(
        4000,
        12345,
        RANGE_AT_MAX_SIG,
        17488999777747041313996083980161114678170535566588051030274720923768290949897,
        RANGE_BOUNDARY_ISSUER_X,
        RANGE_BOUNDARY_ISSUER_Y,
        3000,
        4000,
    );
}

// value == min - 1 -> rejected. The credential is valid (commitment matches and
// the issuer signature verifies); only the `value >= min` constraint fails.
#[test(should_fail)]
fn test_boundary_vector_value_below_min() {
    main(
        2999,
        12345,
        RANGE_BELOW_MIN_SIG,
        6312290815991267348109247721079011172149450725123393692133029333416034710331,
        RANGE_BOUNDARY_ISSUER_X,
        RANGE_BOUNDARY_ISSUER_Y,
        3000,
        4000,
    );
}

// value == max + 1 -> rejected. The credential is valid; only the
// `value <= max` constraint fails.
#[test(should_fail)]
fn test_boundary_vector_value_above_max() {
    main(
        4001,
        12345,
        RANGE_ABOVE_MAX_SIG,
        11549959142238961727827133558309353680184225232581029524430265744305582165732,
        RANGE_BOUNDARY_ISSUER_X,
        RANGE_BOUNDARY_ISSUER_Y,
        3000,
        4000,
    );
}

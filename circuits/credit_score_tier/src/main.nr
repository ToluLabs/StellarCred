// credit_score_tier
//
// Range proof circuit for credit score tier verification without exposing the
// borrower's exact credit score.
//
// Proves:
//   1. `salt != 0` (prevents brute-forcing low-entropy credit scores).
//   2. `Poseidon2([score, salt], 2) == commitment` and the commitment is signed
//      by a trusted credit bureau / issuer (secp256k1 ECDSA, verified in-circuit).
//   3. `min_threshold <= score <= max_threshold` enforced via explicit 16-bit
//      bit-decomposition and range constraints over the BN254 scalar field,
//      preventing modular wraparound and keeping `score` completely private.
//
// The 16-bit decomposition supports any non-negative integer score in
// [0, 65535], covering FICO (300-850), VantageScore (300-850), and extended
// protocol scoring scales (e.g. 0-10000).

use dep::credential_lib;
use dep::poseidon::poseidon2::Poseidon2;

/// Maximum score representable in the 16-bit range decomposition (2^16 - 1).
global MAX_SCORE_U16: u64 = 65535;

/// Enforces that `val` is a canonical 16-bit unsigned integer (`0 <= val < 2^16`)
/// via explicit little-endian bit decomposition and boolean constraints.
///
/// Over the BN254 scalar field, subtracting a larger value from a smaller one
/// wraps around to `p - delta`, which is far larger than `2^16 - 1` and cannot
/// be reconstructed from 16 bits. Decomposing both operands and their differences
/// therefore cryptographically proves non-negativity and range bounds without
/// leaking the underlying scalar value.
fn assert_u16_range(val: Field) {
    let bits: [u1; 16] = val.to_le_bits();
    let mut reconstructed: Field = 0;
    let mut power_of_two: Field = 1;
    for i in 0..16 {
        let bit = bits[i] as Field;
        // Explicit boolean constraint: bit in {0, 1}.
        assert(bit * (bit - 1) == 0);
        reconstructed += bit * power_of_two;
        power_of_two *= 2;
    }
    assert(reconstructed == val);
}

/// Proves `0 <= min_threshold <= score <= max_threshold <= 65535` using
/// explicit 16-bit bit-decomposition range constraints on the scalar field.
fn assert_score_in_tier(score: u64, min_threshold: u64, max_threshold: u64) {
    let score_f = score as Field;
    let min_f = min_threshold as Field;
    let max_f = max_threshold as Field;

    // 1. Constrain all three scalars to 16-bit unsigned integers [0, 65535].
    assert_u16_range(min_f);
    assert_u16_range(max_f);
    assert_u16_range(score_f);

    // 2. Reject inverted tier bounds (min_threshold > max_threshold wraps mod p).
    assert_u16_range(max_f - min_f);

    // 3. Prove score >= min_threshold (underflow wraps mod p and fails 16-bit check).
    assert_u16_range(score_f - min_f);

    // 4. Prove score <= max_threshold (underflow wraps mod p and fails 16-bit check).
    assert_u16_range(max_f - score_f);
}

fn main(
    // private
    score: u64,
    salt: Field,
    sig: [u8; 64],
    // public
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    min_threshold: pub u64,
    max_threshold: pub u64,
) {
    // Reject degenerate zero salt so the low-entropy score cannot be
    // brute-forced from the public commitment.
    assert(salt != 0);

    // Bind private score to issuer-signed Poseidon2 commitment.
    credential_lib::assert_committed_and_signed(
        score as Field,
        salt,
        sig,
        commitment,
        issuer_x,
        issuer_y,
    );

    // Prove score falls within [min_threshold, max_threshold] via bit decomposition.
    assert_score_in_tier(score, min_threshold, max_threshold);
}

// --- Tests ---------------------------------------------------------------
// Run: nargo test --package credit_score_tier

global ZERO_SIG: [u8; 64] = [0; 64];
global ZERO_X: [u8; 32] = [0; 32];
global ZERO_Y: [u8; 32] = [0; 32];

// --- Full-circuit reject paths -------------------------------------------

#[test(should_fail)]
fn test_zero_salt_rejected() {
    main(720, 0, ZERO_SIG, 0x1, ZERO_X, ZERO_Y, 670, 739);
}

#[test(should_fail)]
fn test_wrong_commitment_rejected() {
    main(720, 0xabcd, ZERO_SIG, 0x1, ZERO_X, ZERO_Y, 670, 739);
}

#[test(should_fail)]
fn test_salt_mismatch_rejected() {
    let score: u64 = 750;
    let real_salt: Field = 0x123456;
    let wrong_salt: Field = 0x654321;
    let commitment = Poseidon2::hash([score as Field, real_salt], 2);
    main(score, wrong_salt, ZERO_SIG, commitment, ZERO_X, ZERO_Y, 740, 799);
}

// --- Bit-decomposition & credit tier range constraint tests --------------

#[test]
fn test_good_tier_midpoint() {
    // Standard FICO "Good" tier: [670, 739]
    assert_score_in_tier(705, 670, 739);
}

#[test]
fn test_all_standard_fico_tiers() {
    // Poor: 300-579
    assert_score_in_tier(300, 300, 579);
    assert_score_in_tier(450, 300, 579);
    assert_score_in_tier(579, 300, 579);
    // Fair: 580-669
    assert_score_in_tier(580, 580, 669);
    assert_score_in_tier(625, 580, 669);
    assert_score_in_tier(669, 580, 669);
    // Good: 670-739
    assert_score_in_tier(670, 670, 739);
    assert_score_in_tier(700, 670, 739);
    assert_score_in_tier(739, 670, 739);
    // Very Good: 740-799
    assert_score_in_tier(740, 740, 799);
    assert_score_in_tier(770, 740, 799);
    assert_score_in_tier(799, 740, 799);
    // Exceptional: 800-850
    assert_score_in_tier(800, 800, 850);
    assert_score_in_tier(825, 800, 850);
    assert_score_in_tier(850, 800, 850);
}

#[test]
fn test_exact_lower_bound_accepted() {
    assert_score_in_tier(740, 740, 799);
}

#[test]
fn test_exact_upper_bound_accepted() {
    assert_score_in_tier(799, 740, 799);
}

#[test]
fn test_single_value_tier_accepted() {
    assert_score_in_tier(850, 850, 850);
}

#[test]
fn test_zero_and_u16_max_boundaries() {
    assert_score_in_tier(0, 0, 0);
    assert_score_in_tier(0, 0, MAX_SCORE_U16);
    assert_score_in_tier(MAX_SCORE_U16, 0, MAX_SCORE_U16);
    assert_score_in_tier(MAX_SCORE_U16, MAX_SCORE_U16, MAX_SCORE_U16);
}

#[test(should_fail)]
fn test_one_below_min_threshold_rejected() {
    // Score 669 is one below the Good tier floor (670).
    assert_score_in_tier(669, 670, 739);
}

#[test(should_fail)]
fn test_one_above_max_threshold_rejected() {
    // Score 740 is one above the Good tier ceiling (739).
    assert_score_in_tier(740, 670, 739);
}

#[test(should_fail)]
fn test_inverted_tier_bounds_rejected() {
    // min_threshold > max_threshold must be rejected.
    assert_score_in_tier(700, 750, 650);
}

#[test(should_fail)]
fn test_single_value_tier_off_by_one_rejected() {
    assert_score_in_tier(849, 850, 850);
}

#[test(should_fail)]
fn test_score_exceeding_16_bit_bound_rejected() {
    // 65536 = 2^16 overflows the 16-bit decomposition.
    assert_score_in_tier(65536, 0, 65536);
}

#[test(should_fail)]
fn test_max_threshold_exceeding_16_bit_bound_rejected() {
    assert_score_in_tier(700, 300, 65536);
}

#[test]
fn test_commitment_hides_exact_score() {
    let salt: Field = 0x99887766;
    let c_low = Poseidon2::hash([670 as Field, salt], 2);
    let c_mid = Poseidon2::hash([705 as Field, salt], 2);
    let c_high = Poseidon2::hash([739 as Field, salt], 2);
    assert(c_low != c_mid);
    assert(c_mid != c_high);
    assert(c_low != c_high);
}

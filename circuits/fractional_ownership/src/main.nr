// fractional_ownership
//
// Proves "my private holding balance of tokenized real-world asset `asset_id`
// meets or exceeds `min_share_bps` basis points of `total_supply`" without
// revealing the exact holding balance, bound to a commitment a trusted issuer
// signed (secp256k1 ECDSA, checked in-circuit).
//
// The commitment is Poseidon2::hash([asset_id, holding_balance, salt], 3), so
// the issuer's signature binds BOTH the asset identifier AND the holder's
// balance. A credential issued for one tokenized RWA cannot be replayed to
// prove ownership of another asset.
//
// Fractional ownership is expressed in basis points (1 bps = 0.01%,
// 10_000 bps = 100.00%). The threshold check uses exact u128 cross-multiplication:
//   holding_balance * 10_000 >= total_supply * min_share_bps
// avoiding floating-point truncation and u64 multiplication overflow.

use dep::poseidon::poseidon2::Poseidon2;
use std::ecdsa_secp256k1::verify_signature;

global BPS_DENOMINATOR: u128 = 10000;
global MAX_SHARE_BPS: u64 = 10000;

fn main(
    // private
    //
    // `holding_balance` is u64 rather than Field so `<` / `>=` comparisons
    // are range-constrained rather than wrapping modulo BN254.
    holding_balance: u64,
    salt: Field,
    sig: [u8; 64],
    // public
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    asset_id: pub Field,
    total_supply: pub u64,
    min_share_bps: pub u64,
) {
    // Reject degenerate zero salt (prevents brute-forcing small balances) and
    // degenerate zero asset_id.
    assert(salt != 0);
    assert(asset_id != 0);

    // Bind both the asset identifier and the private holding balance to the
    // issuer-signed commitment.
    assert(
        Poseidon2::hash(
            [asset_id, holding_balance as Field, salt],
            3,
        ) == commitment,
    );

    // Verify the issuer's secp256k1 ECDSA signature over the raw 32-byte
    // commitment digest in-circuit (prehash: false).
    let z: [u8; 32] = commitment.to_be_bytes();
    assert(verify_signature(issuer_x, issuer_y, sig, z));

    assert_fractional_threshold(holding_balance, total_supply, min_share_bps);
}

// Proves that `holding_balance / total_supply >= min_share_bps / 10_000`
// using overflow-free u128 cross-multiplication.
//
// `total_supply` and `min_share_bps` are prover-supplied public inputs, so the
// on-chain verifier must still check them against the target RWA's policy.
fn assert_fractional_threshold(
    holding_balance: u64,
    total_supply: u64,
    min_share_bps: u64,
) {
    // Supply must be strictly positive; a zero-supply asset is undefined.
    assert(total_supply > 0);
    // Ownership share threshold cannot exceed 100% (10_000 bps).
    assert(min_share_bps <= MAX_SHARE_BPS);
    // A single holder cannot legitimately hold more than the total asset supply.
    assert(holding_balance <= total_supply);

    // Exact cross-multiplied comparison:
    //   holding_balance * 10_000 >= total_supply * min_share_bps
    // Both products fit comfortably in u128 (u64::MAX * 10_000 < 2^78 << 2^128).
    let lhs: u128 = (holding_balance as u128) * BPS_DENOMINATOR;
    let rhs: u128 = (total_supply as u128) * (min_share_bps as u128);
    assert(lhs >= rhs);
}

// --- Tests ---------------------------------------------------------------
// Run: nargo test --package fractional_ownership

global FRAC_ZERO_SIG: [u8; 64] = [0; 64];
global FRAC_ZERO_X: [u8; 32] = [0; 32];
global FRAC_ZERO_Y: [u8; 32] = [0; 32];

// Valid demo issuer key + signed commitment for (asset_id=1, holding_balance=5, salt=11).
global DEMO_COMMITMENT: Field = 3940278599574110509082894573703155288578682399002539000188741549450846587704;
global DEMO_ISSUER_X: [u8; 32] = [
    62, 72, 233, 139, 1, 120, 194, 91, 166, 62, 68, 43, 79, 232, 156, 91,
    89, 165, 40, 83, 125, 90, 232, 8, 228, 119, 17, 59, 196, 72, 32, 251,
];
global DEMO_ISSUER_Y: [u8; 32] = [
    7, 217, 196, 88, 103, 117, 28, 168, 249, 234, 195, 188, 47, 23, 13, 0,
    168, 88, 125, 213, 56, 190, 32, 144, 120, 211, 244, 170, 55, 97, 227, 101,
];
global DEMO_SIG: [u8; 64] = [
    64, 182, 151, 147, 210, 248, 157, 212, 88, 87, 97, 189, 148, 209, 175, 16,
    154, 108, 27, 174, 13, 210, 225, 159, 239, 124, 45, 172, 14, 26, 187, 82,
    20, 111, 40, 148, 89, 228, 162, 146, 100, 235, 172, 107, 91, 147, 244, 127,
    190, 242, 249, 91, 65, 60, 146, 175, 66, 3, 197, 87, 67, 224, 17, 158,
];

// --- End-to-end circuit tests (full commitment + ECDSA signature) --------

// Holding 5 / 100 (5.00% = 500 bps) satisfies a 2.50% (250 bps) threshold.
#[test]
fn test_valid_fractional_ownership_proof() {
    main(
        5,
        11,
        DEMO_SIG,
        DEMO_COMMITMENT,
        DEMO_ISSUER_X,
        DEMO_ISSUER_Y,
        1,
        100,
        250,
    );
}

// Exact threshold boundary: holding 5 / 100 (500 bps) == min_share_bps (500).
#[test]
fn test_valid_exact_threshold_proof() {
    main(
        5,
        11,
        DEMO_SIG,
        DEMO_COMMITMENT,
        DEMO_ISSUER_X,
        DEMO_ISSUER_Y,
        1,
        100,
        500,
    );
}

// Off-by-one bps above holding: 5 / 100 (500 bps) < 501 bps must fail.
#[test(should_fail)]
fn test_below_threshold_rejected() {
    main(
        5,
        11,
        DEMO_SIG,
        DEMO_COMMITMENT,
        DEMO_ISSUER_X,
        DEMO_ISSUER_Y,
        1,
        100,
        501,
    );
}

// Cross-asset replay: commitment for asset_id=1 must not verify for asset_id=2.
#[test(should_fail)]
fn test_wrong_asset_id_rejected() {
    main(
        5,
        11,
        DEMO_SIG,
        DEMO_COMMITMENT,
        DEMO_ISSUER_X,
        DEMO_ISSUER_Y,
        2,
        100,
        250,
    );
}

// Balance exceeding total_supply must be rejected even with a valid signature.
#[test(should_fail)]
fn test_balance_exceeds_supply_rejected() {
    main(
        5,
        11,
        DEMO_SIG,
        DEMO_COMMITMENT,
        DEMO_ISSUER_X,
        DEMO_ISSUER_Y,
        1,
        4,
        250,
    );
}

// --- Guard & commitment reject paths -------------------------------------

#[test(should_fail)]
fn test_zero_salt_rejected() {
    main(5, 0, FRAC_ZERO_SIG, 0x1, FRAC_ZERO_X, FRAC_ZERO_Y, 1, 100, 250);
}

#[test(should_fail)]
fn test_zero_asset_id_rejected() {
    main(5, 11, FRAC_ZERO_SIG, 0x1, FRAC_ZERO_X, FRAC_ZERO_Y, 0, 100, 250);
}

#[test(should_fail)]
fn test_wrong_commitment_rejected() {
    main(5, 11, FRAC_ZERO_SIG, 0x1, FRAC_ZERO_X, FRAC_ZERO_Y, 1, 100, 250);
}

#[test(should_fail)]
fn test_salt_mismatch_rejected() {
    let commitment = Poseidon2::hash([1 as Field, 500 as Field, 0xcafe], 3);
    main(500, 0xbabe, FRAC_ZERO_SIG, commitment, FRAC_ZERO_X, FRAC_ZERO_Y, 1, 10000, 500);
}

// --- Property-based boundary tests (logic-only) --------------------------

// Exact boundary: 500 / 10_000 == 5.00% (500 bps).
#[test]
fn test_boundary_exact_bps() {
    assert_fractional_threshold(500, 10000, 500);
}

// Off-by-one token above threshold.
#[test]
fn test_boundary_one_unit_above() {
    assert_fractional_threshold(501, 10000, 500);
}

// Off-by-one token below threshold.
#[test(should_fail)]
fn test_boundary_one_unit_below() {
    assert_fractional_threshold(499, 10000, 500);
}

// Zero threshold allows zero balance.
#[test]
fn test_boundary_zero_threshold_zero_balance() {
    assert_fractional_threshold(0, 1000000, 0);
}

// Full 100% ownership (10_000 bps).
#[test]
fn test_boundary_full_ownership() {
    assert_fractional_threshold(1000000, 1000000, 10000);
}

// 1 unit short of 100% ownership must fail 10_000 bps.
#[test(should_fail)]
fn test_boundary_full_ownership_one_short() {
    assert_fractional_threshold(999999, 1000000, 10000);
}

// Threshold > 10_000 bps (> 100%) is invalid.
#[test(should_fail)]
fn test_threshold_above_100_percent_rejected() {
    assert_fractional_threshold(1000, 1000, 10001);
}

// Zero total supply is invalid.
#[test(should_fail)]
fn test_zero_total_supply_rejected() {
    assert_fractional_threshold(0, 0, 0);
}

// Holding balance > total supply is invalid.
#[test(should_fail)]
fn test_holding_greater_than_supply_rejected() {
    assert_fractional_threshold(1001, 1000, 5000);
}

// Non-divisible fractional rounding: 1 / 3 = 33.3333...% passes 3333 bps.
#[test]
fn test_non_divisible_fraction_passes_floor_bps() {
    assert_fractional_threshold(1, 3, 3333);
}

// Non-divisible fractional rounding: 1 / 3 = 33.3333...% fails 3334 bps.
#[test(should_fail)]
fn test_non_divisible_fraction_fails_ceil_bps() {
    assert_fractional_threshold(1, 3, 3334);
}

// High-precision large RWA supply (10^16 base units, where u64 * 10_000 would
// overflow u64, proving u128 widening handles institutional scale cleanly).
#[test]
fn test_large_supply_no_overflow() {
    let supply: u64 = 10000000000000000; // 1e16
    let balance: u64 = 250000000000000;  // 2.5% = 250 bps
    assert_fractional_threshold(balance, supply, 250);
}

#[test(should_fail)]
fn test_large_supply_one_below_threshold() {
    let supply: u64 = 10000000000000000; // 1e16
    let balance: u64 = 249999999999999;  // 1 unit below 2.5%
    assert_fractional_threshold(balance, supply, 250);
}

// Commitment binding: distinct asset_ids or balances yield distinct commitments.
#[test]
fn test_commitment_binds_asset_and_balance() {
    let salt: Field = 42;
    let c_asset1 = Poseidon2::hash([1 as Field, 500 as Field, salt], 3);
    let c_asset2 = Poseidon2::hash([2 as Field, 500 as Field, salt], 3);
    let c_bal501 = Poseidon2::hash([1 as Field, 501 as Field, salt], 3);
    assert(c_asset1 != c_asset2);
    assert(c_asset1 != c_bal501);
    assert(c_asset2 != c_bal501);
}

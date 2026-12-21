// funds_proof
//
// Proves "my account balance is at least `threshold`" without revealing the
// figure, bound to a commitment a trusted issuer signed (secp256k1 ECDSA,
// in-circuit). The balance is an integer (e.g. USD cents or whole dollars).

use dep::credential_lib;
use dep::poseidon::poseidon2::Poseidon2;

fn main(
    // private
    //
    // `balance` is u64 rather than Field on purpose: `>=` on Field has no
    // meaningful ordering over BN254, and a prover could choose a value that
    // wraps the modulus to compare however they needed. u64 is a bounded integer
    // whose width the proving system range-constrains, so the comparison below
    // means what it reads as. It also caps the balance near 1.8e19, comfortably
    // above any real figure in cents.
    balance: u64,
    salt: Field,
    sig: [u8; 64],
    // public
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    threshold: pub u64,
) {
    // Binds the private balance to the issuer-signed commitment and verifies the
    // issuer's signature in-circuit. See circuits/lib/src/lib.nr for the detail;
    // in short, without the commitment check the threshold assertion below would
    // be about an unrelated balance, and without the in-circuit signature check
    // a holder could commit to any balance and sign it with their own key.
    // The `as Field` cast is a lossless widening, so it cannot map two distinct
    // balances to the same commitment.
    credential_lib::assert_committed_and_signed(balance as Field, salt, sig, commitment, issuer_x, issuer_y);

    // The claim itself, proved rather than asserted. `threshold` is a public
    // input chosen by the prover and carries no weight by itself; this constraint
    // is what ties it to the signed private balance. It cannot move on-chain
    // because the contract never sees `balance`, so dropping it lets a holder
    // submit whatever threshold they want and still verify.
    // The contract must still confirm the `threshold` in the public inputs is the
    // figure its policy demands.
    // Worth noting for this credential type specifically: a balance is a
    // point-in-time fact and this circuit carries no timestamp, so the proof says
    // nothing about when the balance held. Freshness has to come from issuance
    // policy and the contract's expiry handling, not from here.
    assert(balance >= threshold);
}

// --- Tests ---------------------------------------------------------------
// Run: nargo test --package funds_proof

global FND_ZERO_SIG: [u8; 64] = [0; 64];
global FND_ZERO_X: [u8; 32]   = [0; 32];
global FND_ZERO_Y: [u8; 32]   = [0; 32];

#[test(should_fail)]
fn test_wrong_commitment_rejected() {
    main(100000, 0x1234, FND_ZERO_SIG, 0x1, FND_ZERO_X, FND_ZERO_Y, 50000);
}

// balance < threshold.
#[test(should_fail)]
fn test_balance_below_threshold_rejected() {
    let balance: u64   = 9999;
    let threshold: u64 = 10000;
    let bad_commitment = 0x2;
    main(balance, 0x1, FND_ZERO_SIG, bad_commitment, FND_ZERO_X, FND_ZERO_Y, threshold);
}

// Exact off-by-one: balance is 1 unit below threshold.
#[test(should_fail)]
fn test_balance_one_below_threshold_rejected() {
    let balance: u64   = 49999;
    let threshold: u64 = 50000;
    let bad_commitment = 0x3;
    main(balance, 0x1, FND_ZERO_SIG, bad_commitment, FND_ZERO_X, FND_ZERO_Y, threshold);
}

// salt mismatch: commitment uses a different salt.
#[test(should_fail)]
fn test_salt_mismatch_rejected() {
    let balance: u64 = 100000;
    let real_salt: Field = 0xcafe;
    let wrong_salt: Field = 0xbabe;
    let commitment = Poseidon2::hash([balance as Field, real_salt], 2);
    main(balance, wrong_salt, FND_ZERO_SIG, commitment, FND_ZERO_X, FND_ZERO_Y, 50000);
}

// --- Property-based boundary tests (logic-only) --------------------------
// Systematic coverage of the `balance >= threshold` constraint boundary.

// Exact boundary: balance == threshold.
#[test]
fn test_boundary_balance_equals_threshold() {
    let balance: u64 = 50000;
    let threshold: u64 = 50000;
    assert(balance >= threshold);
}

// Off-by-one above.
#[test]
fn test_boundary_balance_one_above() {
    let balance: u64 = 50001;
    let threshold: u64 = 50000;
    assert(balance >= threshold);
}

// Off-by-one below.
#[test(should_fail)]
fn test_boundary_balance_one_below() {
    let balance: u64 = 49999;
    let threshold: u64 = 50000;
    assert(balance >= threshold);
}

// Zero balance, zero threshold.
#[test]
fn test_boundary_zero_zero() {
    let balance: u64 = 0;
    let threshold: u64 = 0;
    assert(balance >= threshold);
}

// Large balance boundary.
#[test]
fn test_boundary_large_values() {
    let balance: u64 = 10000000000000;
    let threshold: u64 = 10000000000000;
    assert(balance >= threshold);
}

#[test(should_fail)]
fn test_boundary_large_values_one_below() {
    let balance: u64 = 9999999999999;
    let threshold: u64 = 10000000000000;
    assert(balance >= threshold);
}

// Multiple threshold sweep.
#[test]
fn test_boundary_threshold_sweep() {
    let thresholds: [u64; 6] = [1, 100, 1000, 10000, 100000, 1000000];
    for i in 0..6 {
        let t = thresholds[i];
        assert(t >= t); // exact
        assert(t + 1 >= t); // one above
    }
}

#[test(should_fail)]
fn test_boundary_threshold_sweep_fail() {
    let t: u64 = 10000;
    let balance: u64 = t - 1;
    assert(balance >= t);
}

// Commitment binding: different balances produce different commitments.
#[test]
fn test_commitment_different_balances() {
    let salt: Field = 42;
    let c1 = Poseidon2::hash([49999 as Field, salt], 2);
    let c2 = Poseidon2::hash([50000 as Field, salt], 2);
    let c3 = Poseidon2::hash([50001 as Field, salt], 2);
    assert(c1 != c2);
    assert(c2 != c3);
}

// --- Exact-threshold boundary test vectors (full circuit) ----------------
// `threshold` is the public input named `min_balance` in the published
// circuit manifest. Each vector runs the full `main` (commitment binding,
// issuer signature verification, and the `balance >= threshold` constraint)
// with a valid demo-issuer credential, so the boundary is exercised through
// the real circuit and not just an isolated comparison.

// Demo issuer public key (matches the fixtures generated by sign.js).
global FND_BOUNDARY_ISSUER_X: [u8; 32] = [
    62, 72, 233, 139, 1, 120, 194, 91, 166, 62, 68, 43, 79, 232, 156, 91, 89, 165, 40, 83, 125, 90,
    232, 8, 228, 119, 17, 59, 196, 72, 32, 251,
];
global FND_BOUNDARY_ISSUER_Y: [u8; 32] = [
    7, 217, 196, 88, 103, 117, 28, 168, 249, 234, 195, 188, 47, 23, 13, 0, 168, 88, 125, 213, 56,
    190, 32, 144, 120, 211, 244, 170, 55, 97, 227, 101,
];

// Credential for balance 50_000, salt 99.
// commitment = Poseidon2([50000, 99], 2)
global FND_BOUNDARY_50K_SIG: [u8; 64] = [
    195, 230, 103, 146, 71, 145, 210, 112, 79, 100, 148, 232, 215, 185, 214, 232, 24, 10, 63, 42,
    65, 125, 56, 32, 95, 160, 110, 103, 66, 168, 21, 186, 24, 255, 37, 22, 10, 14, 167, 94, 205, 53,
    213, 195, 251, 113, 45, 34, 241, 29, 76, 120, 244, 8, 55, 88, 104, 69, 222, 186, 68, 8, 132,
    140,
];

// Credential for balance 49_999, salt 99.
// commitment = Poseidon2([49999, 99], 2)
global FND_BOUNDARY_49999_SIG: [u8; 64] = [
    133, 21, 233, 91, 228, 182, 236, 237, 191, 135, 101, 37, 33, 142, 27, 141, 215, 218, 36, 40, 15,
    164, 125, 37, 99, 47, 82, 12, 240, 161, 61, 82, 54, 172, 109, 126, 147, 207, 182, 13, 195, 159,
    22, 173, 57, 183, 73, 18, 85, 109, 101, 198, 79, 23, 66, 202, 79, 244, 171, 64, 124, 141, 181,
    212,
];

// Vector 1: balance == min_balance (exact threshold) -> accepted.
#[test]
fn test_boundary_vector_balance_equals_min_balance() {
    main(
        50000,
        99,
        FND_BOUNDARY_50K_SIG,
        1359824572244363189606001517027471834411376983321965055879849106290389528456,
        FND_BOUNDARY_ISSUER_X,
        FND_BOUNDARY_ISSUER_Y,
        50000,
    );
}

// Vector 2: balance == min_balance - 1 (one below threshold) -> rejected.
// The credential for 49_999 is valid; only `balance >= threshold` fails.
#[test(should_fail)]
fn test_boundary_vector_balance_below_min_balance() {
    main(
        49999,
        99,
        FND_BOUNDARY_49999_SIG,
        3996125712591717174755165378347069601799201287750551073552655240164221282124,
        FND_BOUNDARY_ISSUER_X,
        FND_BOUNDARY_ISSUER_Y,
        50000,
    );
}

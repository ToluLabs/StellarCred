// scoped_credential_proof
//
// Proves possession of a valid issuer-signed credential AND outputs a
// domain-separated nullifier bound to `(private_key, dapp_scope, nonce)` so a
// proof generated for one dApp cannot be replayed against another protocol
// (issue #1027).
//
// Public inputs:
//   - commitment : Poseidon2([value, salt], 2) signed by the issuer
//   - issuer_x   : secp256k1 issuer public key X coordinate
//   - issuer_y   : secp256k1 issuer public key Y coordinate
//   - dapp_scope : unique identifier for the designated recipient dApp/protocol
//   - nonce      : per-session / per-action freshness nonce
//
// Public output:
//   - nullifier  : Poseidon2([SCOPED_NULLIFIER_DOMAIN, private_key, dapp_scope, nonce], 4)

use dep::credential_lib;
use dep::poseidon::poseidon2::Poseidon2;

fn main(
    // --- private inputs ---------------------------------------------------
    value: Field,
    salt: Field,
    sig: [u8; 64],
    private_key: Field,
    // --- public inputs ----------------------------------------------------
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    dapp_scope: pub Field,
    nonce: pub Field,
) -> pub Field {
    // 1. Bind the private credential value to the issuer-signed commitment.
    assert(salt != 0);
    credential_lib::assert_committed_and_signed(
        value,
        salt,
        sig,
        commitment,
        issuer_x,
        issuer_y,
    );

    // 2. Derive and expose the domain-separated nullifier as a public output.
    credential_lib::derive_scoped_nullifier(private_key, dapp_scope, nonce)
}

// --- Tests -------------------------------------------------------------------
// Run: nargo test --package scoped_credential_proof

global SC_ZERO_SIG: [u8; 64] = [0; 64];
global SC_ZERO_X: [u8; 32] = [0; 32];
global SC_ZERO_Y: [u8; 32] = [0; 32];

#[test]
fn test_nullifier_binds_to_dapp_scope_and_nonce() {
    let pk: Field = 0xdeadbeef1234;
    let scope_a: Field = 0x101;
    let scope_b: Field = 0x202;

    let n_a_1 = credential_lib::derive_scoped_nullifier(pk, scope_a, 1);
    let n_a_1_repeat = credential_lib::derive_scoped_nullifier(pk, scope_a, 1);
    let n_b_1 = credential_lib::derive_scoped_nullifier(pk, scope_b, 1);
    let n_a_2 = credential_lib::derive_scoped_nullifier(pk, scope_a, 2);

    assert(n_a_1 == n_a_1_repeat);
    assert(n_a_1 != n_b_1);
    assert(n_a_1 != n_a_2);
    assert(n_b_1 != n_a_2);
}

#[test]
fn test_distinct_holders_produce_distinct_nullifiers() {
    let scope: Field = 0x101;
    let nonce: Field = 99;
    let n1 = credential_lib::derive_scoped_nullifier(0xaaaa, scope, nonce);
    let n2 = credential_lib::derive_scoped_nullifier(0xbbbb, scope, nonce);
    assert(n1 != n2);
}

#[test(should_fail)]
fn test_zero_salt_rejected() {
    let commitment = Poseidon2::hash([1, 0], 2);
    let _ = main(1, 0, SC_ZERO_SIG, 0x1234, commitment, SC_ZERO_X, SC_ZERO_Y, 0x101, 1);
}

#[test(should_fail)]
fn test_commitment_mismatch_rejected() {
    let commitment = Poseidon2::hash([1, 0x55], 2);
    let _ = main(2, 0x55, SC_ZERO_SIG, 0x1234, commitment, SC_ZERO_X, SC_ZERO_Y, 0x101, 1);
}

#[test(should_fail)]
fn test_invalid_signature_rejected() {
    let commitment = Poseidon2::hash([1, 0x55], 2);
    let _ = main(1, 0x55, SC_ZERO_SIG, 0x1234, commitment, SC_ZERO_X, SC_ZERO_Y, 0x101, 1);
}

#[test(should_fail)]
fn test_zero_private_key_rejected() {
    let _ = credential_lib::derive_scoped_nullifier(0, 0x101, 1);
}

#[test(should_fail)]
fn test_zero_dapp_scope_rejected() {
    let _ = credential_lib::derive_scoped_nullifier(0x1234, 0, 1);
}

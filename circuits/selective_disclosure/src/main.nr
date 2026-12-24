// selective_disclosure
//
// Proves knowledge of specific revealed attributes from a multi-attribute
// credential bound to a single issuer-signed commitment without disclosing any
// unselected attributes (issue #1025).
//
// Commitment scheme:
//   commitment = Poseidon2::hash(
//       [COMMITMENT_DOMAIN, attr_0, ..., attr_7, salt],
//       10,
//   )
//
// Selective disclosure constraint (for every slot i in 0..NUM_ATTRIBUTES):
//   - If disclosure_mask[i] == 1: revealed_attributes[i] == attributes[i]
//   - If disclosure_mask[i] == 0: revealed_attributes[i] == 0
//
// Trust model:
//   1. Commitment binding proves all NUM_ATTRIBUTES private fields (both
//      revealed and hidden) match the single commitment signed by the issuer.
//   2. Non-zero salt ensures hiding so low-entropy attributes cannot be
//      brute-forced from the public commitment.
//   3. In-circuit secp256k1 ECDSA verification binds the commitment to the
//      registered issuer public key without revealing the signature on-chain.
//   4. Unselected slots are constrained to zero in `revealed_attributes` so no
//      unselected private data can be leaked or smuggled through public inputs.

use dep::poseidon::poseidon2::Poseidon2;
use std::ecdsa_secp256k1::verify_signature;

pub global NUM_ATTRIBUTES: u32 = 8;

// Domain separation tag ("SD_COMMIT" in ASCII) so multi-attribute commitments
// can never collide with 2-arity or 3-arity single-credential commitments.
pub global COMMITMENT_DOMAIN: Field = 0x53445f434f4d4d4954;

/// Computes the domain-separated hiding Poseidon2 commitment over all
/// credential attributes and the blinding salt.
pub fn compute_attributes_commitment(
    attributes: [Field; NUM_ATTRIBUTES],
    salt: Field,
) -> Field {
    assert(salt != 0);
    Poseidon2::hash(
        [
            COMMITMENT_DOMAIN,
            attributes[0],
            attributes[1],
            attributes[2],
            attributes[3],
            attributes[4],
            attributes[5],
            attributes[6],
            attributes[7],
            salt,
        ],
        10,
    )
}

/// Verifies commitment binding over all attributes and enforces that every
/// revealed slot matches its committed attribute while every hidden slot is
/// constrained to zero.
pub fn verify_selective_disclosure(
    attributes: [Field; NUM_ATTRIBUTES],
    salt: Field,
    commitment: Field,
    disclosure_mask: [u1; NUM_ATTRIBUTES],
    revealed_attributes: [Field; NUM_ATTRIBUTES],
) {
    let computed = compute_attributes_commitment(attributes, salt);
    assert(computed == commitment);

    for i in 0..NUM_ATTRIBUTES {
        let bit = disclosure_mask[i] as Field;
        let expected_revealed = bit * attributes[i];
        assert(revealed_attributes[i] == expected_revealed);
    }
}

fn main(
    // --- private inputs ---------------------------------------------------
    attributes: [Field; NUM_ATTRIBUTES],
    salt: Field,
    sig: [u8; 64],
    // --- public inputs ----------------------------------------------------
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    disclosure_mask: pub [u1; NUM_ATTRIBUTES],
    revealed_attributes: pub [Field; NUM_ATTRIBUTES],
) {
    verify_selective_disclosure(
        attributes,
        salt,
        commitment,
        disclosure_mask,
        revealed_attributes,
    );

    let z: [u8; 32] = commitment.to_be_bytes();
    assert(verify_signature(issuer_x, issuer_y, sig, z));
}

// --- Tests -------------------------------------------------------------------
// Run: nargo test --package selective_disclosure

global SD_ZERO_SIG: [u8; 64] = [0; 64];
global SD_ZERO_X: [u8; 32] = [0; 32];
global SD_ZERO_Y: [u8; 32] = [0; 32];

fn sample_attributes() -> [Field; NUM_ATTRIBUTES] {
    [19950515, 840, 120000, 1, 2, 20260101, 42, 9999]
}

#[test]
fn test_reveal_single_attribute_hides_others() {
    let attrs = sample_attributes();
    let salt: Field = 0x123456789abcdef;
    let commitment = compute_attributes_commitment(attrs, salt);

    // Reveal only index 1 (country code = 840)
    let mask: [u1; NUM_ATTRIBUTES] = [0, 1, 0, 0, 0, 0, 0, 0];
    let revealed: [Field; NUM_ATTRIBUTES] = [0, 840, 0, 0, 0, 0, 0, 0];

    verify_selective_disclosure(attrs, salt, commitment, mask, revealed);
}

#[test]
fn test_reveal_subset_of_attributes() {
    let attrs = sample_attributes();
    let salt: Field = 0xdeadbeef01;
    let commitment = compute_attributes_commitment(attrs, salt);

    // Reveal indices 0, 3, and 7
    let mask: [u1; NUM_ATTRIBUTES] = [1, 0, 0, 1, 0, 0, 0, 1];
    let revealed: [Field; NUM_ATTRIBUTES] = [19950515, 0, 0, 1, 0, 0, 0, 9999];

    verify_selective_disclosure(attrs, salt, commitment, mask, revealed);
}

#[test]
fn test_reveal_all_attributes() {
    let attrs = sample_attributes();
    let salt: Field = 0x7777;
    let commitment = compute_attributes_commitment(attrs, salt);

    let mask: [u1; NUM_ATTRIBUTES] = [1, 1, 1, 1, 1, 1, 1, 1];
    verify_selective_disclosure(attrs, salt, commitment, mask, attrs);
}

#[test]
fn test_reveal_zero_attributes_possession_only() {
    let attrs = sample_attributes();
    let salt: Field = 0x9999;
    let commitment = compute_attributes_commitment(attrs, salt);

    let mask: [u1; NUM_ATTRIBUTES] = [0; NUM_ATTRIBUTES];
    let revealed: [Field; NUM_ATTRIBUTES] = [0; NUM_ATTRIBUTES];
    verify_selective_disclosure(attrs, salt, commitment, mask, revealed);
}

#[test]
fn test_commitment_is_hiding_and_binding() {
    let attrs = sample_attributes();
    let c1 = compute_attributes_commitment(attrs, 11);
    let c2 = compute_attributes_commitment(attrs, 22);
    assert(c1 != c2);
    assert(c1 != 0);

    let mut mutated = attrs;
    mutated[6] = 43;
    let c3 = compute_attributes_commitment(mutated, 11);
    assert(c1 != c3);
}

#[test(should_fail)]
fn test_zero_salt_rejected() {
    let attrs = sample_attributes();
    let _ = compute_attributes_commitment(attrs, 0);
}

#[test(should_fail)]
fn test_tampered_hidden_attribute_breaks_commitment() {
    let attrs = sample_attributes();
    let salt: Field = 0x5555;
    let commitment = compute_attributes_commitment(attrs, salt);

    // Mutate an UNREVEALED attribute (index 2) while keeping revealed index 1 intact.
    let mut tampered = attrs;
    tampered[2] = 999999;

    let mask: [u1; NUM_ATTRIBUTES] = [0, 1, 0, 0, 0, 0, 0, 0];
    let revealed: [Field; NUM_ATTRIBUTES] = [0, 840, 0, 0, 0, 0, 0, 0];
    verify_selective_disclosure(tampered, salt, commitment, mask, revealed);
}

#[test(should_fail)]
fn test_forged_revealed_attribute_rejected() {
    let attrs = sample_attributes();
    let salt: Field = 0x4444;
    let commitment = compute_attributes_commitment(attrs, salt);

    // Mask reveals index 1, but public revealed value is forged (826 != 840).
    let mask: [u1; NUM_ATTRIBUTES] = [0, 1, 0, 0, 0, 0, 0, 0];
    let forged_revealed: [Field; NUM_ATTRIBUTES] = [0, 826, 0, 0, 0, 0, 0, 0];
    verify_selective_disclosure(attrs, salt, commitment, mask, forged_revealed);
}

#[test(should_fail)]
fn test_nonzero_hidden_slot_rejected() {
    let attrs = sample_attributes();
    let salt: Field = 0x3333;
    let commitment = compute_attributes_commitment(attrs, salt);

    // Index 0 is NOT selected by mask, so supplying a non-zero revealed value must fail.
    let mask: [u1; NUM_ATTRIBUTES] = [0, 1, 0, 0, 0, 0, 0, 0];
    let leaky_revealed: [Field; NUM_ATTRIBUTES] = [19950515, 840, 0, 0, 0, 0, 0, 0];
    verify_selective_disclosure(attrs, salt, commitment, mask, leaky_revealed);
}

#[test(should_fail)]
fn test_wrong_salt_rejected() {
    let attrs = sample_attributes();
    let commitment = compute_attributes_commitment(attrs, 0xaaaa);

    let mask: [u1; NUM_ATTRIBUTES] = [0, 1, 0, 0, 0, 0, 0, 0];
    let revealed: [Field; NUM_ATTRIBUTES] = [0, 840, 0, 0, 0, 0, 0, 0];
    verify_selective_disclosure(attrs, 0xbbbb, commitment, mask, revealed);
}

#[test(should_fail)]
fn test_main_rejects_invalid_issuer_signature() {
    let attrs = sample_attributes();
    let salt: Field = 0x2222;
    let commitment = compute_attributes_commitment(attrs, salt);
    let mask: [u1; NUM_ATTRIBUTES] = [0, 1, 0, 0, 0, 0, 0, 0];
    let revealed: [Field; NUM_ATTRIBUTES] = [0, 840, 0, 0, 0, 0, 0, 0];

    main(
        attrs,
        salt,
        SD_ZERO_SIG,
        commitment,
        SD_ZERO_X,
        SD_ZERO_Y,
        mask,
        revealed,
    );
}

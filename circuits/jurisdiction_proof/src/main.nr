// jurisdiction_proof
//
// Proves jurisdiction eligibility bound to a commitment a trusted issuer signed
// (secp256k1 ECDSA, in-circuit). Country codes are ISO 3166-1 numeric
// (US=840, IR=364, KP=408); unused slots in the list are 0.
//
// mode = 0 (denylist): proves "my country is NOT in the restricted list"
// mode = 1 (allowlist): proves "my country IS in the allowed list"

use dep::credential_lib;
use dep::poseidon::poseidon2::Poseidon2;

// Fixed at compile time, not passed in. A ZK circuit is a fixed set of
// constraints, so the loop below unrolls into exactly RESTRICTED_LEN
// comparisons that every proof must satisfy. If the list length were a runtime
// value the prover controlled, they could shorten it and skip the entries that
// would have caught them.
global RESTRICTED_LEN: u32 = 8;

fn main(
    // private
    country_code: u64,
    salt: Field,
    sig: [u8; 64],
    // public
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    restricted: pub [u64; RESTRICTED_LEN],
    mode: pub u64,
) {
    // Binds the private country code to the issuer-signed commitment and
    // verifies the issuer's signature in-circuit. circuits/lib/src/lib.nr has the
    // detail. The consequence of losing either constraint is sharper here than
    // elsewhere: without the commitment check a holder could present a genuine
    // signed commitment and separately claim any country, which is exactly the
    // sanctions bypass this circuit exists to prevent.
    // The salt matters more here than in the threshold circuits, too. There are
    // only about 250 ISO 3166-1 numeric codes, so an unsalted commitment could be
    // reversed in a few hundred hashes and the holder's country read straight off
    // the public inputs.
    credential_lib::assert_committed_and_signed(country_code as Field, salt, sig, commitment, issuer_x, issuer_y);

    // Mode must be 0 (denylist) or 1 (allowlist).
    assert((mode == 0) | (mode == 1));

    if mode == 0 {
        // Denylist: country must NOT match any entry.
        // Non-membership, proved rather than asserted. `restricted` is public and
        // `country_code` is not, so the contract cannot run this check itself: it
        // never sees the country. Every slot must be compared, because a single
        // skipped entry is a jurisdiction that passes sanctions screening.
        // Two consequences of `restricted` being a prover-supplied public input:
        //   - The contract MUST check the list against its own policy. A prover who
        //     submits an all-zero list produces a perfectly valid proof of nothing.
        //   - Zero padding does double duty. Padding slots are 0, so the loop also
        //     enforces `country_code != 0`, rejecting a credential with an empty or
        //     unset country. This guard is incidental rather than designed: it holds
        //     only while at least one slot is still padding, and it vanishes the
        //     moment all RESTRICTED_LEN slots carry real codes.
        //     Whoever fills the last slot must add an explicit
        //     `assert(country_code != 0)` here in the same change. It has to go here
        //     and nowhere else, because `country_code` is a private input that never
        //     reaches the verifier, so the contract cannot make up for its loss.
        for i in 0..RESTRICTED_LEN {
            assert(country_code != restricted[i]);
        }
    } else {
        // Allowlist: country must match at least one entry.
        let mut found: bool = false;
        for i in 0..RESTRICTED_LEN {
            if country_code == restricted[i] {
                found = true;
            }
        }
        assert(found);
    }
}

// --- Tests ---------------------------------------------------------------
// Run: nargo test --package jurisdiction_proof

global JUR_ZERO_SIG: [u8; 64] = [0; 64];
global JUR_ZERO_X: [u8; 32]   = [0; 32];
global JUR_ZERO_Y: [u8; 32]   = [0; 32];

// All-zeros restricted list (unused slots); wrong commitment still fails.
#[test(should_fail)]
fn test_wrong_commitment_rejected() {
    let restricted: [u64; 8] = [0; 8];
    main(566, 0xabcd, JUR_ZERO_SIG, 0x1, JUR_ZERO_X, JUR_ZERO_Y, restricted, 0);
}

// Country IS in the restricted list; must be rejected even with correct commitment.
// (Uses wrong commitment so circuit fails at commitment check, demonstrating the
// conceptual guard; full acceptance test requires real secp256k1 vectors.)
#[test(should_fail)]
fn test_restricted_country_rejected() {
    // US = 840 is in restricted list at index 0
    let country_code: u64    = 840;
    let restricted: [u64; 8] = [840, 364, 408, 0, 0, 0, 0, 0];
    let bad_commitment        = 0x2;
    main(country_code, 0x1, JUR_ZERO_SIG, bad_commitment, JUR_ZERO_X, JUR_ZERO_Y, restricted, 0);
}

// Country matches a mid-list restricted entry (index 3).
#[test(should_fail)]
fn test_restricted_country_mid_list_rejected() {
    let country_code: u64    = 408; // KP = North Korea
    let restricted: [u64; 8] = [0, 0, 0, 408, 0, 0, 0, 0];
    let bad_commitment        = 0x3;
    main(country_code, 0x1, JUR_ZERO_SIG, bad_commitment, JUR_ZERO_X, JUR_ZERO_Y, restricted, 0);
}

// salt mismatch.
#[test(should_fail)]
fn test_salt_mismatch_rejected() {
    let cc: u64 = 566; // Nigeria; not restricted
    let real_salt: Field  = 0x1234;
    let wrong_salt: Field = 0x5678;
    let restricted: [u64; 8] = [840, 364, 408, 0, 0, 0, 0, 0];
    let commitment = Poseidon2::hash([cc as Field, real_salt], 2);
    main(cc, wrong_salt, JUR_ZERO_SIG, commitment, JUR_ZERO_X, JUR_ZERO_Y, restricted, 0);
}

// Denylist pass - logic test without full commitment verification.
#[test]
fn test_denylist_pass_logic() {
    let country_code: u64 = 566;
    let restricted: [u64; 8] = [840, 364, 408, 0, 0, 0, 0, 0];
    let mode: u64 = 0;
    assert((mode == 0) | (mode == 1));
    if mode == 0 {
        for i in 0..8 {
            assert(country_code != restricted[i]);
        }
    }
}

// Allowlist pass - logic test without full commitment verification.
#[test]
fn test_allowlist_pass_logic() {
    let country_code: u64 = 566;
    let restricted: [u64; 8] = [566, 276, 356, 0, 0, 0, 0, 0];
    let mode: u64 = 1;
    assert((mode == 0) | (mode == 1));
    if mode == 1 {
        let mut found: bool = false;
        for i in 0..8 {
            if country_code == restricted[i] {
                found = true;
            }
        }
        assert(found);
    }
}

// Denylist fail - logic test.
#[test(should_fail)]
fn test_denylist_fail_logic() {
    let country_code: u64 = 840;
    let restricted: [u64; 8] = [840, 364, 408, 0, 0, 0, 0, 0];
    let mode: u64 = 0;
    assert((mode == 0) | (mode == 1));
    if mode == 0 {
        for i in 0..8 {
            assert(country_code != restricted[i]);
        }
    }
}

// Allowlist fail - logic test.
#[test(should_fail)]
fn test_allowlist_fail_logic() {
    let country_code: u64 = 840;
    let restricted: [u64; 8] = [566, 276, 356, 0, 0, 0, 0, 0];
    let mode: u64 = 1;
    assert((mode == 0) | (mode == 1));
    if mode == 1 {
        let mut found: bool = false;
        for i in 0..8 {
            if country_code == restricted[i] {
                found = true;
            }
        }
        assert(found);
    }
}

// Invalid mode - must be rejected.
#[test(should_fail)]
fn test_invalid_mode() {
    let mode: u64 = 2;
    assert((mode == 0) | (mode == 1));
}

// --- Denylist rejection with valid credentials (full circuit) -------------
// The denylist "rejected" tests above use a wrong commitment and a zero
// signature, so they fail at the commitment check before the denylist loop
// runs, and stay green even if the loop is deleted. These run the full
// circuit with credentials the demo issuer really signed (same key and salt
// as Prover.toml), so the only constraint left to fail is
// `country_code != restricted[i]`. The accept test is the control: the same
// list and a valid credential for an unlisted country pass, which shows the
// rejections come from the denylist and not from the credential.
// The matching nargo-execute vectors are in
// circuits/testvectors/edge/jurisdiction_proof.json.

// Demo issuer public key (matches the fixtures generated by sign.js).
global JUR_DENY_ISSUER_X: [u8; 32] = [
    62, 72, 233, 139, 1, 120, 194, 91, 166, 62, 68, 43, 79, 232, 156, 91, 89, 165, 40, 83, 125, 90,
    232, 8, 228, 119, 17, 59, 196, 72, 32, 251,
];
global JUR_DENY_ISSUER_Y: [u8; 32] = [
    7, 217, 196, 88, 103, 117, 28, 168, 249, 234, 195, 188, 47, 23, 13, 0, 168, 88, 125, 213, 56,
    190, 32, 144, 120, 211, 244, 170, 55, 97, 227, 101,
];

global JUR_DENY_SALT: Field = 77;
global JUR_DENYLIST_MODE: u64 = 0;

// US (840), IR (364) and KP (408) are restricted; the rest is zero padding.
global JUR_DENYLIST: [u64; 8] = [840, 364, 408, 0, 0, 0, 0, 0];

// Credential for country 566 (NG, not restricted), salt 77: the Prover.toml credential.
// commitment = Poseidon2([566, 77], 2)
global JUR_DENY_NG_COMMITMENT: Field =
    2680082864261061846279169728698682008067918015162700438905450749141437749581;
global JUR_DENY_NG_SIG: [u8; 64] = [
    180, 213, 195, 188, 87, 181, 74, 213, 182, 243, 80, 33, 194, 38, 78, 47, 49, 33, 175, 25, 192,
    17, 226, 3, 82, 68, 206, 188, 204, 137, 2, 105, 78, 60, 196, 3, 7, 153, 240, 241, 15, 36, 80, 64,
    239, 51, 29, 28, 170, 207, 254, 199, 132, 198, 222, 211, 214, 11, 95, 85, 236, 187, 146, 169,
];

// Credential for country 840 (US, first restricted slot), salt 77.
// commitment = Poseidon2([840, 77], 2)
global JUR_DENY_US_COMMITMENT: Field =
    10806292626528597951269110727827731973538720210260159599374280337379865571879;
global JUR_DENY_US_SIG: [u8; 64] = [
    228, 45, 237, 153, 183, 181, 34, 249, 144, 207, 12, 23, 136, 109, 66, 156, 177, 254, 213, 45,
    229, 103, 81, 1, 245, 244, 58, 91, 50, 200, 188, 227, 52, 76, 138, 11, 141, 66, 191, 40, 49, 231,
    29, 27, 23, 168, 4, 182, 144, 147, 90, 130, 126, 218, 238, 153, 238, 118, 183, 215, 60, 1, 254,
    127,
];

// Credential for country 408 (KP, last restricted slot), salt 77.
// commitment = Poseidon2([408, 77], 2)
global JUR_DENY_KP_COMMITMENT: Field =
    20322172739959881537685487008980738760363922550172457670605603095012806125820;
global JUR_DENY_KP_SIG: [u8; 64] = [
    92, 214, 78, 3, 59, 105, 205, 142, 230, 53, 111, 87, 117, 52, 68, 18, 52, 157, 201, 171, 130, 19,
    108, 112, 72, 229, 119, 165, 255, 36, 10, 98, 32, 45, 53, 10, 134, 133, 231, 205, 250, 235, 216,
    38, 27, 72, 145, 190, 216, 15, 225, 209, 196, 21, 75, 33, 133, 161, 219, 155, 53, 36, 117, 243,
];

// Control: valid credential, country not on the denylist -> accepted.
#[test]
fn test_denylist_valid_credential_unlisted_country_accepted() {
    main(
        566,
        JUR_DENY_SALT,
        JUR_DENY_NG_SIG,
        JUR_DENY_NG_COMMITMENT,
        JUR_DENY_ISSUER_X,
        JUR_DENY_ISSUER_Y,
        JUR_DENYLIST,
        JUR_DENYLIST_MODE,
    );
}

// Valid credential for the country in the first denylist slot -> rejected.
#[test(should_fail)]
fn test_denylist_valid_credential_first_slot_rejected() {
    main(
        840,
        JUR_DENY_SALT,
        JUR_DENY_US_SIG,
        JUR_DENY_US_COMMITMENT,
        JUR_DENY_ISSUER_X,
        JUR_DENY_ISSUER_Y,
        JUR_DENYLIST,
        JUR_DENYLIST_MODE,
    );
}

// Valid credential for the country in the last non-padding slot -> rejected.
// Catches a loop that stops early and skips later entries.
#[test(should_fail)]
fn test_denylist_valid_credential_last_listed_slot_rejected() {
    main(
        408,
        JUR_DENY_SALT,
        JUR_DENY_KP_SIG,
        JUR_DENY_KP_COMMITMENT,
        JUR_DENY_ISSUER_X,
        JUR_DENY_ISSUER_Y,
        JUR_DENYLIST,
        JUR_DENYLIST_MODE,
    );
}

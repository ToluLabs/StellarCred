// age_verification
//
// Calendar-exact age verification circuit with dynamic Gregorian leap-year
// handling and UTC timezone offset calibration (issue #1035).
//
// Unlike the frozen v1 `age_proof` circuit (which compares epoch days against
// `threshold_years * 365` and therefore drifts 4-5 days early by age 18), this
// circuit commits to the holder's exact Gregorian date of birth (`YYYYMMDD`),
// verifies the issuer's secp256k1 signature over the salted Poseidon2 commitment,
// calibrates the public UTC Unix timestamp by the public biased timezone offset
// (`UTC-12:00` = 0 .. `UTC+00:00` = 720 .. `UTC+14:00` = 1560), and proves exact
// Gregorian calendar age satisfaction (including Feb 29 leap-day rules and
// century non-leap years such as 1900 and 2100).
//
// Trust model:
//   - `salt != 0` blocks unsalted rainbow-table reversal over ~36,500 DOB values.
//   - `assert_committed_and_signed` binds the private `dob_yyyymmdd` to a trusted
//     issuer's secp256k1 ECDSA signature without revealing the signature or DOB.
//   - `current_utc_timestamp`, `tz_offset_biased_minutes`, and `threshold_years`
//     are public inputs that the verifying contract/policy MUST validate against
//     ledger time and its required age/timezone policy.

use dep::credential_lib;
use dep::credential_lib::date;
use dep::poseidon::poseidon2::Poseidon2;

fn main(
    // private
    dob_yyyymmdd: u64,
    salt: Field,
    sig: [u8; 64],
    // public
    commitment: pub Field,
    issuer_x: pub [u8; 32],
    issuer_y: pub [u8; 32],
    current_utc_timestamp: pub u64,
    tz_offset_biased_minutes: pub u64,
    threshold_years: pub u32,
) {
    // Reject zero salt to preserve hiding over the small domain of human birth dates.
    assert(salt != 0);

    // Bind private YYYYMMDD date of birth to the issuer-signed Poseidon2 commitment.
    credential_lib::assert_committed_and_signed(
        dob_yyyymmdd as Field,
        salt,
        sig,
        commitment,
        issuer_x,
        issuer_y,
    );

    // Enforce exact Gregorian calendar age verification with leap-year and
    // timezone offset calibration.
    date::assert_at_least_age_at_timestamp(
        dob_yyyymmdd,
        current_utc_timestamp,
        tz_offset_biased_minutes,
        threshold_years,
    );
}

// --- Tests ---------------------------------------------------------------
// Run: nargo test --package age_verification

global ZERO_SIG: [u8; 64] = [0; 64];
global ZERO_X: [u8; 32] = [0; 32];
global ZERO_Y: [u8; 32] = [0; 32];

#[test(should_fail)]
fn test_zero_salt_rejected() {
    main(
        20000101,
        0,
        ZERO_SIG,
        0x1,
        ZERO_X,
        ZERO_Y,
        1709258400, // 2024-03-01T02:00:00Z
        720,        // UTC+00:00
        18,
    );
}

#[test(should_fail)]
fn test_wrong_commitment_rejected() {
    main(
        20000101,
        0xabcd,
        ZERO_SIG,
        0x1,
        ZERO_X,
        ZERO_Y,
        1709258400,
        720,
        18,
    );
}

#[test(should_fail)]
fn test_salt_mismatch_rejected() {
    let dob: u64 = 20000101;
    let commitment = Poseidon2::hash([dob as Field, 0xdead], 2);
    main(
        dob,
        0xbeef,
        ZERO_SIG,
        commitment,
        ZERO_X,
        ZERO_Y,
        1709258400,
        720,
        18,
    );
}

// --- Calibrated date boundary tests (logic-only) -------------------------

#[test]
fn test_18_plus_exact_birthday_utc_and_eastern_boundary() {
    // DOB 2006-03-01:
    //   2024-03-01T02:00:00Z (1709258400) at UTC+00:00 (720) -> 2024-03-01 (PASS)
    date::assert_at_least_age_at_timestamp(20060301, 1709258400, 720, 18);
    //   2024-02-29T23:30:00Z (1709249400) at UTC+01:00 (780) -> 2024-03-01 (PASS)
    date::assert_at_least_age_at_timestamp(20060301, 1709249400, 780, 18);
}

#[test(should_fail)]
fn test_18_plus_rejected_when_timezone_shifts_back_to_leap_day() {
    // DOB 2006-03-01, 2024-03-01T02:00:00Z at UTC-05:00 (420) -> local 2024-02-29 (FAIL)
    date::assert_at_least_age_at_timestamp(20060301, 1709258400, 420, 18);
}

#[test]
fn test_21_plus_leapling_exact_boundary() {
    // DOB 2004-02-29 -> turns 21 on 2025-03-01 (2025 is non-leap).
    // 2025-03-01T00:00:00Z = 1740787200.
    date::assert_at_least_age_at_timestamp(20040229, 1740787200, 720, 21);
}

#[test(should_fail)]
fn test_21_plus_leapling_rejected_on_feb_28() {
    // DOB 2004-02-29 -> on 2025-02-28T23:59:59Z (1740787199) at UTC+0 -> FAIL.
    date::assert_at_least_age_at_timestamp(20040229, 1740787199, 720, 21);
}

#[test]
fn test_20_plus_leapling_passes_on_leap_day() {
    // DOB 2004-02-29 -> turns 20 on 2024-02-29 (2024 IS leap).
    // 2024-02-29T00:00:00Z = 1709164800.
    date::assert_at_least_age_at_timestamp(20040229, 1709164800, 720, 20);
}

#[test(should_fail)]
fn test_invalid_dob_feb_29_in_common_year_rejected() {
    date::assert_at_least_age_at_timestamp(20030229, 1740787200, 720, 18);
}

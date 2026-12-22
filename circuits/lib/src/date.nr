// Gregorian calendar date verification and timezone-calibrated age checks (#1035).
//
// Static epoch-day division (e.g. `(now - dob) / 365` or `365.25`) drifts across
// leap years and ignores UTC day boundaries, producing false positives and false
// negatives near exact 18th / 21st birthdays.
//
// This module implements exact proleptic Gregorian calendar arithmetic using
// Howard Hinnant's civil/days bijection shifted to `0000-03-01` (pure unsigned
// `u64` arithmetic with zero underflow for pre-1970 birth dates), together with
// biased UTC timezone offset calibration covering `UTC-12:00` through `UTC+14:00`.

/// Days between the shifted Gregorian epoch `0000-03-01` and Unix epoch `1970-01-01`.
pub global EPOCH_0000_03_01_TO_1970_DAYS: u64 = 719468;

/// Seconds in one standard UTC day (86,400).
pub global SECONDS_PER_DAY: u64 = 86400;

/// Seconds in one minute.
pub global SECONDS_PER_MINUTE: u64 = 60;

/// Timezone offset bias in minutes so every valid IANA UTC offset
/// (`UTC-12:00` = -720 min .. `UTC+14:00` = +840 min) is encoded as a
/// non-negative `u64` in `[0, 1560]`:
///   - `0`    -> `UTC-12:00`
///   - `420`  -> `UTC-05:00`
///   - `720`  -> `UTC+00:00`
///   - `780`  -> `UTC+01:00`
///   - `1260` -> `UTC+09:00`
///   - `1560` -> `UTC+14:00`
pub global TZ_OFFSET_BIAS_MINUTES: u64 = 720;

/// Maximum valid biased timezone offset (`UTC+14:00` = 720 + 840).
pub global MAX_TZ_OFFSET_BIASED: u64 = 1560;

/// Precomputed `EPOCH_0000_03_01_TO_1970_DAYS * SECONDS_PER_DAY - TZ_OFFSET_BIAS_MINUTES * SECONDS_PER_MINUTE`
/// = 62,162,035,200 - 43,200 = 62,161,992,000.
/// Adding this constant to `utc_timestamp_seconds + tz_offset_biased_minutes * 60`
/// yields strictly positive seconds since `0000-03-01T00:00:00` even at
/// `utc_timestamp_seconds == 0` and `UTC-12:00` (`tz_offset_biased_minutes == 0`).
pub global EPOCH_SHIFT_SECONDS_BIASED: u64 = 62161992000;

/// Maximum supported human age threshold in years (prevents overflow and rejects nonsense claims).
pub global MAX_AGE_THRESHOLD_YEARS: u32 = 200;

/// Minimum and maximum supported Gregorian calendar years.
pub global MIN_YEAR: u32 = 1900;
pub global MAX_YEAR: u32 = 9999;

/// A Gregorian civil calendar date `(year, month, day)`.
pub struct CivilDate {
    pub year: u32,
    pub month: u8,
    pub day: u8,
}

/// Returns `true` iff `year` is a Gregorian leap year:
/// divisible by 4, except century years not divisible by 400.
pub fn is_leap_year(year: u32) -> bool {
    let div4 = (year % 4) == 0;
    let div100 = (year % 100) == 0;
    let div400 = (year % 400) == 0;
    div4 & ((!div100) | div400)
}

/// Returns the exact number of days in `month` (1..=12) of `year`.
/// Returns `0` for an out-of-range month.
pub fn days_in_month(year: u32, month: u8) -> u8 {
    if (month == 1)
        | (month == 3)
        | (month == 5)
        | (month == 7)
        | (month == 8)
        | (month == 10)
        | (month == 12) {
        31
    } else if (month == 4) | (month == 6) | (month == 9) | (month == 11) {
        30
    } else if month == 2 {
        if is_leap_year(year) { 29 } else { 28 }
    } else {
        0
    }
}

/// Returns `true` iff `date` is a valid Gregorian calendar date in `[MIN_YEAR, MAX_YEAR]`.
pub fn is_valid_date(date: CivilDate) -> bool {
    let year_ok = (date.year >= MIN_YEAR) & (date.year <= MAX_YEAR);
    let month_ok = (date.month >= 1) & (date.month <= 12);
    let max_day = days_in_month(date.year, date.month);
    let day_ok = (date.day >= 1) & (date.day <= max_day);
    year_ok & month_ok & day_ok
}

/// Asserts that `date` is a valid Gregorian calendar date.
pub fn assert_valid_date(date: CivilDate) {
    assert(is_valid_date(date));
}

/// Encodes a valid `CivilDate` into packed decimal `YYYYMMDD` (`year * 10000 + month * 100 + day`).
pub fn to_yyyymmdd(date: CivilDate) -> u64 {
    assert_valid_date(date);
    (date.year as u64) * 10000 + (date.month as u64) * 100 + (date.day as u64)
}

/// Decodes packed decimal `YYYYMMDD` into a validated `CivilDate`.
/// Rejects out-of-range years, months, days, and non-existent leap days (e.g. `20230229`, `21000229`).
pub fn from_yyyymmdd(encoded: u64) -> CivilDate {
    assert(encoded >= (MIN_YEAR as u64) * 10000 + 101);
    assert(encoded <= (MAX_YEAR as u64) * 10000 + 1231);

    let year_u64 = encoded / 10000;
    let rem = encoded - year_u64 * 10000;
    let month_u64 = rem / 100;
    let day_u64 = rem - month_u64 * 100;

    let date = CivilDate {
        year: year_u64 as u32,
        month: month_u64 as u8,
        day: day_u64 as u8,
    };
    assert_valid_date(date);
    date
}

/// Converts a valid `CivilDate` to days since the shifted Gregorian epoch `0000-03-01`.
/// Implements Howard Hinnant's proleptic Gregorian algorithm in pure unsigned `u64` arithmetic.
pub fn days_from_civil(date: CivilDate) -> u64 {
    assert_valid_date(date);

    let m = date.month as u64;
    let d = date.day as u64;
    let y: u64 = if m <= 2 {
        (date.year as u64) - 1
    } else {
        date.year as u64
    };

    let era = y / 400;
    let yoe = y - era * 400;
    let m_adj = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * m_adj + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe
}

/// Converts days since `0000-03-01` back to a `CivilDate` (exact inverse of `days_from_civil`).
pub fn civil_from_days(z: u64) -> CivilDate {
    let era = z / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    let date = CivilDate {
        year: year as u32,
        month: m as u8,
        day: d as u8,
    };
    assert_valid_date(date);
    date
}

/// Derives the local Gregorian calendar date from a UTC Unix timestamp (seconds since
/// `1970-01-01T00:00:00Z`) calibrated by `tz_offset_biased_minutes` (`UTC-12:00` = 0,
/// `UTC+00:00` = 720, `UTC+14:00` = 1560).
///
/// Bounding `utc_timestamp_seconds` keeps the shifted calculation well within `u64`
/// and ensures the resulting calendar date stays within `[MIN_YEAR, MAX_YEAR]`.
pub fn civil_from_utc_timestamp(
    utc_timestamp_seconds: u64,
    tz_offset_biased_minutes: u64,
) -> CivilDate {
    assert(tz_offset_biased_minutes <= MAX_TZ_OFFSET_BIASED);
    // Upper bound (~year 9999) prevents overflow when adding EPOCH_SHIFT_SECONDS_BIASED.
    assert(utc_timestamp_seconds <= 253402214400);

    let shifted_seconds =
        utc_timestamp_seconds + EPOCH_SHIFT_SECONDS_BIASED + tz_offset_biased_minutes * SECONDS_PER_MINUTE;
    let local_days = shifted_seconds / SECONDS_PER_DAY;
    civil_from_days(local_days)
}

/// Computes the exact first calendar date on which a person born on `dob` reaches
/// `threshold_years` of age.
///
/// Leap-day (Feb 29) semantics:
///   - If `dob` is Feb 29 and `dob.year + threshold_years` is a leap year, the
///     qualifying date is Feb 29 of that year.
///   - If `dob` is Feb 29 and `dob.year + threshold_years` is NOT a leap year,
///     Feb 29 does not exist in that year, so the threshold is reached on Mar 1
///     (the first calendar day after a full Gregorian year cycle completes).
pub fn qualifying_birthday(dob: CivilDate, threshold_years: u32) -> CivilDate {
    assert_valid_date(dob);
    assert(threshold_years <= MAX_AGE_THRESHOLD_YEARS);

    let target_year = dob.year + threshold_years;
    assert(target_year <= MAX_YEAR);

    let is_feb_29 = (dob.month == 2) & (dob.day == 29);
    let target_is_leap = is_leap_year(target_year);

    if is_feb_29 & (!target_is_leap) {
        CivilDate { year: target_year, month: 3, day: 1 }
    } else {
        CivilDate { year: target_year, month: dob.month, day: dob.day }
    }
}

/// Returns `true` iff `lhs` is on or after `rhs` in Gregorian chronological order.
pub fn is_date_ge(lhs: CivilDate, rhs: CivilDate) -> bool {
    to_yyyymmdd(lhs) >= to_yyyymmdd(rhs)
}

/// Returns `true` iff `current` is on or after the exact qualifying birthday for
/// `dob` and `threshold_years`.
pub fn is_at_least_age(dob: CivilDate, current: CivilDate, threshold_years: u32) -> bool {
    let qualifying = qualifying_birthday(dob, threshold_years);
    is_date_ge(current, qualifying)
}

/// Asserts that `current` is on or after the exact qualifying birthday for `dob`
/// and `threshold_years` (exact Gregorian calendar semantics, no 365/365.25 drift).
pub fn assert_at_least_age(dob: CivilDate, current: CivilDate, threshold_years: u32) {
    assert(is_at_least_age(dob, current, threshold_years));
}

/// Full calibrated age verification from packed `YYYYMMDD` birth date, public UTC
/// Unix timestamp (seconds), biased timezone offset (minutes), and age threshold.
pub fn assert_at_least_age_at_timestamp(
    dob_yyyymmdd: u64,
    current_utc_timestamp: u64,
    tz_offset_biased_minutes: u64,
    threshold_years: u32,
) {
    let dob = from_yyyymmdd(dob_yyyymmdd);
    let current = civil_from_utc_timestamp(current_utc_timestamp, tz_offset_biased_minutes);
    assert_at_least_age(dob, current, threshold_years);
}

// --- Unit Tests --------------------------------------------------------------

#[test]
fn test_gregorian_leap_year_rules() {
    // Divisible by 400 -> leap year
    assert(is_leap_year(2000));
    assert(is_leap_year(2400));
    // Divisible by 100 but not 400 -> NOT leap year
    assert(!is_leap_year(1900));
    assert(!is_leap_year(2100));
    assert(!is_leap_year(2200));
    // Divisible by 4 but not 100 -> leap year
    assert(is_leap_year(1996));
    assert(is_leap_year(2004));
    assert(is_leap_year(2020));
    assert(is_leap_year(2024));
    // Not divisible by 4 -> NOT leap year
    assert(!is_leap_year(1999));
    assert(!is_leap_year(2001));
    assert(!is_leap_year(2023));
    assert(!is_leap_year(2025));
}

#[test]
fn test_days_in_month_all_months() {
    let expected_common: [u8; 12] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let expected_leap: [u8; 12] = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    for i in 0..12 {
        let month = (i + 1) as u8;
        assert(days_in_month(2023, month) == expected_common[i]);
        assert(days_in_month(2024, month) == expected_leap[i]);
        assert(days_in_month(2100, month) == expected_common[i]);
        assert(days_in_month(2000, month) == expected_leap[i]);
    }
    assert(days_in_month(2024, 0) == 0);
    assert(days_in_month(2024, 13) == 0);
}

#[test]
fn test_civil_days_roundtrip_key_dates() {
    let samples: [CivilDate; 10] = [
        CivilDate { year: 1900, month: 1, day: 1 },
        CivilDate { year: 1950, month: 5, day: 15 },
        CivilDate { year: 1969, month: 12, day: 31 },
        CivilDate { year: 1970, month: 1, day: 1 },
        CivilDate { year: 2000, month: 2, day: 29 },
        CivilDate { year: 2004, month: 2, day: 29 },
        CivilDate { year: 2024, month: 2, day: 29 },
        CivilDate { year: 2024, month: 3, day: 1 },
        CivilDate { year: 2026, month: 12, day: 17 },
        CivilDate { year: 2100, month: 3, day: 1 },
    ];
    for i in 0..10 {
        let d = samples[i];
        let days = days_from_civil(d);
        let back = civil_from_days(days);
        assert(back.year == d.year);
        assert(back.month == d.month);
        assert(back.day == d.day);
    }
    // Verify exact Unix epoch anchor: 1970-01-01 == EPOCH_0000_03_01_TO_1970_DAYS.
    assert(days_from_civil(CivilDate { year: 1970, month: 1, day: 1 }) == EPOCH_0000_03_01_TO_1970_DAYS);
    assert(days_from_civil(CivilDate { year: 1969, month: 12, day: 31 }) == EPOCH_0000_03_01_TO_1970_DAYS - 1);
    // 2024-02-29 is immediately followed by 2024-03-01.
    let feb29 = days_from_civil(CivilDate { year: 2024, month: 2, day: 29 });
    let mar01 = days_from_civil(CivilDate { year: 2024, month: 3, day: 1 });
    assert(mar01 == feb29 + 1);
    // 2100 is NOT a leap year: 2100-02-28 is immediately followed by 2100-03-01.
    let c_feb28 = days_from_civil(CivilDate { year: 2100, month: 2, day: 28 });
    let c_mar01 = days_from_civil(CivilDate { year: 2100, month: 3, day: 1 });
    assert(c_mar01 == c_feb28 + 1);
}

#[test(should_fail)]
fn test_invalid_feb_29_common_year_rejected() {
    let _ = from_yyyymmdd(20230229);
}

#[test(should_fail)]
fn test_invalid_feb_29_century_non_leap_rejected() {
    let _ = from_yyyymmdd(21000229);
}

#[test(should_fail)]
fn test_invalid_april_31_rejected() {
    let _ = from_yyyymmdd(20050431);
}

#[test(should_fail)]
fn test_invalid_month_13_rejected() {
    let _ = from_yyyymmdd(20051301);
}

#[test]
fn test_exact_18_plus_and_21_plus_birthdays() {
    // Born 2006-06-15 -> turns 18 on 2024-06-15 (5 leap days elapsed: 2008, 2012, 2016, 2020, 2024).
    // Naive `365 * 18` would wrongly accept 2024-06-10..2024-06-14!
    let dob18 = from_yyyymmdd(20060615);
    assert(!is_at_least_age(dob18, from_yyyymmdd(20240610), 18));
    assert(!is_at_least_age(dob18, from_yyyymmdd(20240614), 18));
    assert(is_at_least_age(dob18, from_yyyymmdd(20240615), 18));
    assert(is_at_least_age(dob18, from_yyyymmdd(20240616), 18));

    // Born 2003-03-01 -> turns 21 on 2024-03-01 (2024 is leap year; Feb 29 is 1 day early!).
    let dob21 = from_yyyymmdd(20030301);
    assert(!is_at_least_age(dob21, from_yyyymmdd(20240228), 21));
    assert(!is_at_least_age(dob21, from_yyyymmdd(20240229), 21));
    assert(is_at_least_age(dob21, from_yyyymmdd(20240301), 21));
}

#[test]
fn test_leapling_feb_29_birth_date_semantics() {
    // Born on leap day 2004-02-29:
    let leapling = from_yyyymmdd(20040229);

    // 18+ in non-leap year 2022 -> qualifying date is 2022-03-01.
    assert(!is_at_least_age(leapling, from_yyyymmdd(20220228), 18));
    assert(is_at_least_age(leapling, from_yyyymmdd(20220301), 18));

    // 20+ in leap year 2024 -> qualifying date is 2024-02-29.
    assert(!is_at_least_age(leapling, from_yyyymmdd(20240228), 20));
    assert(is_at_least_age(leapling, from_yyyymmdd(20240229), 20));

    // 21+ in non-leap year 2025 -> qualifying date is 2025-03-01.
    assert(!is_at_least_age(leapling, from_yyyymmdd(20250228), 21));
    assert(is_at_least_age(leapling, from_yyyymmdd(20250301), 21));

    // Born on century leap day 2000-02-29, 21+ in 2021 -> 2021-03-01.
    let century_leapling = from_yyyymmdd(20000229);
    assert(!is_at_least_age(century_leapling, from_yyyymmdd(20210228), 21));
    assert(is_at_least_age(century_leapling, from_yyyymmdd(20210301), 21));
}

#[test]
fn test_timezone_offset_utc_day_boundary_calibration() {
    // 2024-03-01T02:00:00Z = 1709258400
    //   - At UTC+00:00 (720): local date is 2024-03-01 -> 18+ for DOB 2006-03-01.
    //   - At UTC-05:00 (420): local date is 2024-02-29 -> still 17 for DOB 2006-03-01!
    let ts_mar1_0200z: u64 = 1709258400;
    let utc0 = civil_from_utc_timestamp(ts_mar1_0200z, 720);
    assert((utc0.year == 2024) & (utc0.month == 3) & (utc0.day == 1));
    let utc_minus5 = civil_from_utc_timestamp(ts_mar1_0200z, 420);
    assert((utc_minus5.year == 2024) & (utc_minus5.month == 2) & (utc_minus5.day == 29));

    let dob = from_yyyymmdd(20060301);
    assert(is_at_least_age(dob, utc0, 18));
    assert(!is_at_least_age(dob, utc_minus5, 18));

    // 2024-02-29T23:30:00Z = 1709249400
    //   - At UTC+00:00 (720): local date is 2024-02-29 -> still 17.
    //   - At UTC+01:00 (780): local date is 2024-03-01 -> already 18!
    let ts_feb29_2330z: u64 = 1709249400;
    let d_utc = civil_from_utc_timestamp(ts_feb29_2330z, 720);
    let d_plus1 = civil_from_utc_timestamp(ts_feb29_2330z, 780);
    assert((d_utc.year == 2024) & (d_utc.month == 2) & (d_utc.day == 29));
    assert((d_plus1.year == 2024) & (d_plus1.month == 3) & (d_plus1.day == 1));
    assert(!is_at_least_age(dob, d_utc, 18));
    assert(is_at_least_age(dob, d_plus1, 18));

    // Extreme IANA offsets at Unix epoch (1970-01-01T00:00:00Z = 0):
    //   - UTC-12:00 (0)    -> 1969-12-31 (no underflow!)
    //   - UTC+14:00 (1560) -> 1970-01-01
    let d_min = civil_from_utc_timestamp(0, 0);
    assert((d_min.year == 1969) & (d_min.month == 12) & (d_min.day == 31));
    let d_max = civil_from_utc_timestamp(0, MAX_TZ_OFFSET_BIASED);
    assert((d_max.year == 1970) & (d_max.month == 1) & (d_max.day == 1));
}

#[test]
fn test_pre_1970_dob_exact_age() {
    // Born 1950-05-15, checked on 2024-05-15T00:00:00Z (1715731200) at UTC+0 (720) -> age 74.
    assert_at_least_age_at_timestamp(19500515, 1715731200, 720, 74);
    // Checked at UTC-5 (420) -> local date is 2024-05-14 -> only 73!
    let local = civil_from_utc_timestamp(1715731200, 420);
    assert(!is_at_least_age(from_yyyymmdd(19500515), local, 74));
    assert(is_at_least_age(from_yyyymmdd(19500515), local, 73));
}

#[test(should_fail)]
fn test_timezone_offset_above_max_rejected() {
    let _ = civil_from_utc_timestamp(1709258400, MAX_TZ_OFFSET_BIASED + 1);
}

#[test(should_fail)]
fn test_age_below_threshold_at_timestamp_rejected() {
    // Born 2006-03-01, UTC 2024-03-01T02:00:00Z at UTC-05:00 -> local 2024-02-29 -> fails 18+!
    assert_at_least_age_at_timestamp(20060301, 1709258400, 420, 18);
}

#[test(should_fail)]
fn test_threshold_above_max_rejected() {
    let _ = qualifying_birthday(from_yyyymmdd(20000101), MAX_AGE_THRESHOLD_YEARS + 1);
}

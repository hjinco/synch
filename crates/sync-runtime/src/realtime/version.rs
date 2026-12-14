use super::Fault;
use chrono::NaiveDate;

/// Enable for both native and Wasm clients at the v3 rollout.
pub const MIN_SUPPORTED_API_VERSION: Option<&str> = None;

// API releases use YYYY.MM.DD with an optional positive numeric build.
fn release(value: &str) -> Option<(NaiveDate, u64)> {
    let (date, suffix) = value.split_at_checked(10)?;
    let mut parts = date.split('.');
    let mut number = |width| {
        let part = parts.next()?;
        (part.len() == width && part.bytes().all(|c| c.is_ascii_digit()))
            .then(|| part.parse::<u32>().ok())?
    };
    let day = NaiveDate::from_ymd_opt(number(4)? as i32, number(2)?, number(2)?)?;
    let build = if suffix.is_empty() {
        0
    } else {
        let digits = suffix.strip_prefix('.')?;
        if digits.starts_with('0') || !digits.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        digits.parse().ok()?
    };
    Some((day, build))
}

pub(super) fn check(actual: Option<&str>, minimum: &str) -> Result<(), Fault> {
    let required = release(minimum).ok_or_else(|| Fault::invalid("Invalid minimum API release"))?;
    if actual.and_then(release).is_some_and(|v| v >= required) {
        return Ok(());
    }
    Err(Fault::Server {
        code: "server_update_required".into(),
        message: format!("Update the Synch server to {minimum} or later before syncing"),
    })
}

#[test]
fn dated_api_releases_require_a_valid_date_and_compare_builds_numerically() {
    for actual in [
        None,
        Some("2026.12.12.99"),
        Some("2027.02.29"),
        Some("2027.1.01"),
        Some("2026.12.13.beta"),
    ] {
        assert!(check(actual, "2026.12.13").is_err());
    }
    assert!(check(Some("2026.12.13"), "2026.12.13").is_ok());
    assert!(check(Some("2026.12.13"), "2026.12.13.1").is_err());
    assert!(check(Some("2026.12.13.10"), "2026.12.13.2").is_ok());
    assert!(check(Some("2026.12.14"), "2026.12.13.10").is_ok());
}

use super::Fault;
use chrono::NaiveDate;

/// Raise the shared floor only after the self-hosted grace period.
pub const MIN_SUPPORTED_API_VERSION: Option<&str> = None;

/// API releases use YYYY.MM.DD with an optional positive numeric build.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ApiVersion {
    date: NaiveDate,
    build: u64,
}

impl ApiVersion {
    pub(super) const FIRST_V3: Self = Self {
        date: NaiveDate::from_ymd_opt(2026, 12, 15).unwrap(),
        build: 0,
    };

    pub fn parse(value: &str) -> Option<Self> {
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
        Some(Self { date: day, build })
    }
}

pub(super) fn check(actual: Option<ApiVersion>, minimum: &str) -> Result<(), Fault> {
    let required =
        ApiVersion::parse(minimum).ok_or_else(|| Fault::invalid("Invalid minimum API release"))?;
    if actual.is_some_and(|v| v >= required) {
        return Ok(());
    }
    Err(update_required())
}

pub(super) fn update_required() -> Fault {
    Fault::Server {
        code: "server_update_required".into(),
        message: "Update the Synch server to the latest version to resume sync".into(),
    }
}

#[test]
fn dated_api_releases_require_a_valid_date_and_compare_builds_numerically() {
    let check = |actual: Option<&str>, minimum| check(actual.and_then(ApiVersion::parse), minimum);
    for actual in [
        None,
        Some("2026.12.12.99"),
        Some("2027.02.29"),
        Some("2027.1.01"),
        Some("2026.12.13.beta"),
        Some("2026.12.13.0"),
        Some("2026.12.13.01"),
        Some("2026.12.13.18446744073709551616"),
        Some("2026.12.13."),
        Some("2026.12.1한"),
    ] {
        assert!(check(actual, "2026.12.13").is_err());
    }
    assert!(matches!(check(None, "bad floor"), Err(Fault::Invalid(_))));
    assert!(check(Some("2026.12.13"), "2026.12.13").is_ok());
    assert!(check(Some("2026.12.13"), "2026.12.13.1").is_err());
    assert!(check(Some("2026.12.13.10"), "2026.12.13.2").is_ok());
    assert!(check(Some("2026.12.14"), "2026.12.13.10").is_ok());
}

//! Diagnostic records: what each sync event and error shows, how error
//! messages are redacted, and the text a user can share.

pub mod files;
use serde_json::Value;

/// A detail value. Text is quoted in the shared text.
#[derive(Clone, Debug, PartialEq)]
pub enum Detail {
    Text(String),
    Number(f64),
    Flag(bool),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    pub fn name(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
    pub fn parse(name: &str) -> Option<Self> {
        [Self::Info, Self::Warn, Self::Error]
            .into_iter()
            .find(|level| level.name() == name)
    }
}

/// One diagnostic entry. Details keep their order.
#[derive(Clone, Debug, PartialEq)]
pub struct Record {
    pub timestamp: String,
    pub level: Level,
    pub event: String,
    pub details: Vec<(String, Detail)>,
}

const MAX_MESSAGE_UNITS: usize = 300;
const REDACTED: &str = "<redacted>";
const SAFE_NAMES: &[&str] = &[
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "AbortError",
    "DataError",
    "InvalidAccessError",
    "NotSupportedError",
    "OperationError",
    "QuotaExceededError",
    "ApiRequestError",
    "RemoteVaultUnavailableError",
    "SyncBlobUploadError",
    "SyncRealtimeConnectionError",
    "SyncRealtimeError",
];
const SAFE_CODES: &[&str] = &[
    "bad_request",
    "blob_not_found",
    "blob_not_staged",
    "conflict",
    sync_protocol::realtime::CURSOR_AHEAD,
    "duplicate_mutation_id",
    "forbidden",
    "invalid_cursor_range",
    "local_vault_replaced",
    "no_history",
    "not_deleted",
    "not_found",
    "quota_exceeded",
    "restore_commit_pending",
    "size_mismatch",
    "sync_paused",
    "stale_revision",
    "unauthorized",
    "unavailable",
    "version_mismatch",
];

struct Builder<'a> {
    event: &'a Value,
    details: Vec<(String, Detail)>,
}

impl Builder<'_> {
    fn value(value: &Value) -> Option<Detail> {
        match value {
            Value::String(text) => Some(Detail::Text(text.clone())),
            Value::Number(n) => n.as_f64().map(Detail::Number),
            Value::Bool(flag) => Some(Detail::Flag(*flag)),
            _ => None,
        }
    }
    /// A field the event always has.
    fn field(mut self, name: &str) -> Self {
        let value = Self::value(&self.event[name]).unwrap_or(Detail::Text(String::new()));
        self.details.push((name.into(), value));
        self
    }
    /// A field shown only when present.
    fn optional(mut self, name: &str) -> Self {
        if let Some(value) = self.event.get(name).and_then(Self::value) {
            self.details.push((name.into(), value));
        }
        self
    }
    /// A field shown only when present and not empty.
    fn nonempty(self, name: &str) -> Self {
        match &self.event[name] {
            Value::String(text) if text.is_empty() => self,
            Value::Bool(false) | Value::Null => self,
            Value::Number(n) if n.as_f64() == Some(0.0) => self,
            _ => self.optional(name),
        }
    }
}

/// The record of a typed sync event.
pub fn event(event: &Value, timestamp: &str) -> Option<Record> {
    let kind = event["type"].as_str()?;
    let b = Builder {
        event,
        details: Vec::new(),
    };
    let (level, b) = match kind {
        "session_started" => (Level::Info, b.field("pluginVersion")),
        "file_transfer_stage" => {
            let level = if event["status"] == "failed" {
                Level::Error
            } else {
                Level::Info
            };
            let mut b = b
                .field("direction")
                .field("operationId")
                .field("stage")
                .field("status")
                .optional("path");
            // A null size means the transfer did not know it.
            match event.get("sizeBytes") {
                Some(Value::Null) => b
                    .details
                    .push(("sizeBytes".into(), Detail::Text("unknown".into()))),
                Some(_) => b = b.optional("sizeBytes"),
                None => (),
            }
            (level, b)
        }
        "sync_reconciled" => (
            Level::Info,
            b.field("source")
                .field("filesScanned")
                .field("filesQueuedForUpsert")
                .field("filesQueuedForDelete"),
        ),
        "sync_started" | "sync_completed" => (Level::Info, b.field("source")),
        "connection_state_changed" => (Level::Info, b.field("state")),
        "work_scheduled" => (Level::Info, b.field("mode")),
        "retry_scheduled" => (Level::Warn, b.field("attempt").field("delayMs")),
        "remote_vault_unavailable" => (Level::Error, b.field("reason")),
        "storage_quota_exceeded" => (Level::Error, b),
        "file_snapshot_reverified" => (
            Level::Info,
            b.field("path")
                .field("stage")
                .optional("expectedMtime")
                .optional("actualMtime")
                .optional("expectedCtime")
                .optional("actualCtime")
                .field("hashMatched"),
        ),
        "file_snapshot_changed" => (
            Level::Warn,
            b.field("path")
                .field("stage")
                .field("check")
                .optional("expectedSize")
                .optional("actualSize")
                .optional("bytesRead")
                .optional("limitBytes")
                .optional("bufferBytes")
                .optional("expectedMtime")
                .optional("actualMtime")
                .optional("expectedCtime")
                .optional("actualCtime"),
        ),
        "installation_deferred" => (Level::Warn, b.field("reason")),
        "rollback_rejected" => (
            Level::Warn,
            b.field("localRevision").field("remoteRevision"),
        ),
        "local_file_queued" => (
            Level::Info,
            b.field("operation")
                .field("path")
                .nonempty("source")
                .nonempty("oldPath"),
        ),
        "file_sync_started" => (
            Level::Info,
            b.field("direction").field("operation").field("path"),
        ),
        "file_sync_completed" => (
            Level::Info,
            b.field("direction")
                .field("operation")
                .field("path")
                .optional("revision"),
        ),
        "file_sync_failed" => (
            Level::Error,
            b.field("direction")
                .field("operation")
                .field("path")
                .nonempty("oldPath")
                .field("reason"),
        ),
        _ => return None,
    };
    Some(Record {
        timestamp: timestamp.into(),
        level,
        event: kind.into(),
        details: b.details,
    })
}

/// What the host could read from an error object.
pub struct ErrorParts<'a> {
    pub name: &'a str,
    pub code: &'a str,
    pub status: Option<f64>,
    pub message: &'a str,
}

/// The record of a sync error. Only allowlisted names and codes and a
/// redacted, bounded message are kept.
pub fn error(
    phase: &str,
    classification: Option<&str>,
    parts: ErrorParts<'_>,
    timestamp: &str,
) -> Record {
    let level = if classification == Some("offline") {
        Level::Warn
    } else {
        Level::Error
    };
    let mut details = vec![("phase".into(), Detail::Text(phase.into()))];
    if let Some(classification) = classification.filter(|c| !c.is_empty()) {
        details.push(("classification".into(), Detail::Text(classification.into())));
    }
    let name = if SAFE_NAMES.contains(&parts.name) {
        parts.name
    } else {
        "Error"
    };
    details.push(("name".into(), Detail::Text(name.into())));
    let message = sanitize(parts.message);
    if !message.is_empty() {
        details.push(("message".into(), Detail::Text(message)));
    }
    if safe_code(parts.code) {
        details.push(("code".into(), Detail::Text(parts.code.into())));
    }
    if let Some(status) = parts.status {
        details.push(("status".into(), Detail::Number(status)));
    }
    Record {
        timestamp: timestamp.into(),
        level,
        event: "sync_error".into(),
        details,
    }
}

fn safe_code(code: &str) -> bool {
    SAFE_CODES.contains(&code)
        || code
            .strip_prefix("http_")
            .is_some_and(|digits| digits.len() == 3 && digits.bytes().all(|b| b.is_ascii_digit()))
}

/// JavaScript's `\s`.
fn space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// JavaScript's `\w` without the `u` flag.
fn word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn boundary(chars: &[char], at: usize) -> bool {
    let before = at.checked_sub(1).is_some_and(|i| word(chars[i]));
    let after = chars.get(at).is_some_and(|c| word(*c));
    before != after
}

/// Matches `text` case-insensitively for ASCII at `at`. Returns the end.
fn keyword(chars: &[char], at: usize, text: &str) -> Option<usize> {
    let mut i = at;
    for expected in text.chars() {
        if !chars.get(i)?.eq_ignore_ascii_case(&expected) {
            return None;
        }
        i += 1;
    }
    Some(i)
}

/// `\s*[:=]\s*` at `at`. Returns the end.
fn separator(chars: &[char], at: usize) -> Option<usize> {
    let mut i = at;
    while chars.get(i).is_some_and(|c| space(*c)) {
        i += 1;
    }
    if !matches!(chars.get(i), Some(':' | '=')) {
        return None;
    }
    i += 1;
    while chars.get(i).is_some_and(|c| space(*c)) {
        i += 1;
    }
    Some(i)
}

/// Replaces every match left to right, like a global regular expression.
/// `matcher` returns the match end and its replacement.
fn replace_all(text: &str, matcher: impl Fn(&[char], usize) -> Option<(usize, String)>) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if let Some((end, replacement)) = matcher(&chars, i).filter(|(end, _)| *end > i) {
            out.push_str(&replacement);
            i = end;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn slice(chars: &[char], from: usize, to: usize) -> String {
    chars[from..to].iter().collect()
}

/// `\b(authorization)(\s*[:=]\s*)[^\r\n]*`
fn authorization(chars: &[char], at: usize) -> Option<(usize, String)> {
    if !boundary(chars, at) {
        return None;
    }
    let name = keyword(chars, at, "authorization")?;
    let value = separator(chars, name)?;
    let mut end = value;
    while chars.get(end).is_some_and(|c| *c != '\r' && *c != '\n') {
        end += 1;
    }
    Some((end, format!("{}{REDACTED}", slice(chars, at, value))))
}

/// `\bBearer\s+[^\s,;]+`
fn bearer(chars: &[char], at: usize) -> Option<(usize, String)> {
    if !boundary(chars, at) {
        return None;
    }
    let mut i = keyword(chars, at, "bearer")?;
    let spaces = i;
    while chars.get(i).is_some_and(|c| space(*c)) {
        i += 1;
    }
    let token = i;
    while chars
        .get(i)
        .is_some_and(|c| !space(*c) && *c != ',' && *c != ';')
    {
        i += 1;
    }
    (i > token && token > spaces).then(|| (i, format!("Bearer {REDACTED}")))
}

const SECRETS: &[(&str, &str)] = &[
    ("access", "token"),
    ("refresh", "token"),
    ("session", "token"),
    ("client", "secret"),
    ("api", "key"),
    ("vault", "key"),
];

/// `\b(access[_-]?token|...|password)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)`
fn secret(chars: &[char], at: usize) -> Option<(usize, String)> {
    if !boundary(chars, at) {
        return None;
    }
    let named = SECRETS
        .iter()
        .find_map(|(first, second)| {
            let mut i = keyword(chars, at, first)?;
            if matches!(chars.get(i), Some('_' | '-')) && keyword(chars, i + 1, second).is_some() {
                i += 1;
            }
            keyword(chars, i, second)
        })
        .or_else(|| keyword(chars, at, "password"))?;
    let value = separator(chars, named)?;
    let quoted = |quote: char| {
        if chars.get(value) != Some(&quote) {
            return None;
        }
        let close = chars[value + 1..].iter().position(|c| *c == quote)?;
        Some(value + 1 + close + 1)
    };
    let end = quoted('"').or_else(|| quoted('\'')).or_else(|| {
        let mut i = value;
        while chars
            .get(i)
            .is_some_and(|c| !space(*c) && !matches!(c, ',' | ';' | '&'))
        {
            i += 1;
        }
        (i > value).then_some(i)
    })?;
    Some((end, format!("{}{REDACTED}", slice(chars, at, value))))
}

fn segment(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// `\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b`
fn jwt(chars: &[char], at: usize) -> Option<(usize, String)> {
    if !boundary(chars, at) || chars.get(at..at + 3)? != ['e', 'y', 'J'] {
        return None;
    }
    let run = |from: usize| {
        let mut i = from;
        while chars.get(i).is_some_and(|c| segment(*c)) {
            i += 1;
        }
        (i > from).then_some(i)
    };
    let first = run(at + 3)?;
    if chars.get(first) != Some(&'.') {
        return None;
    }
    let second = run(first + 1)?;
    if chars.get(second) != Some(&'.') {
        return None;
    }
    let third = second + 1;
    let longest = run(third)?;
    // The final boundary may fall inside the last segment.
    (third + 1..=longest)
        .rev()
        .find(|end| boundary(chars, *end))
        .map(|end| (end, REDACTED.to_owned()))
}

/// Redacts credentials, flattens control characters and bounds the length
/// in UTF-16 code units.
pub fn sanitize(message: &str) -> String {
    let redacted = replace_all(message, authorization);
    let redacted = replace_all(&redacted, bearer);
    let redacted = replace_all(&redacted, secret);
    let redacted = replace_all(&redacted, jwt);
    let flattened: String = redacted
        .chars()
        .map(|c| {
            if (c as u32) <= 31 || c as u32 == 127 {
                ' '
            } else {
                c
            }
        })
        .collect();
    let trimmed = flattened.trim_matches(space);
    if trimmed.encode_utf16().count() <= MAX_MESSAGE_UNITS {
        return trimmed.into();
    }
    let mut units = 0;
    let mut out = String::new();
    for c in trimmed.chars() {
        units += c.len_utf16();
        if units > MAX_MESSAGE_UNITS - 1 {
            break;
        }
        out.push(c);
    }
    out.push('…');
    out
}

/// JavaScript's `String(number)` for the values diagnostics record.
fn number(value: f64) -> String {
    if value.is_nan() {
        "NaN".into()
    } else if value.is_infinite() {
        if value > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if value == 0.0 {
        "0".into()
    } else if value == value.trunc() && value.abs() < 1e21 {
        format!("{value:.0}")
    } else {
        value.to_string()
    }
}

fn format_value(value: &Detail) -> String {
    match value {
        Detail::Text(text) => serde_json::to_string(text).unwrap_or_default(),
        Detail::Number(n) => number(*n),
        Detail::Flag(flag) => flag.to_string(),
    }
}

pub fn line(record: &Record) -> String {
    let mut line = format!(
        "[{}] {} {}",
        record.timestamp,
        record.level.name().to_uppercase(),
        record.event
    );
    for (key, value) in &record.details {
        line.push(' ');
        line.push_str(key);
        line.push('=');
        line.push_str(&format_value(value));
    }
    line
}

pub fn text(version: &str, records: &[Record]) -> String {
    let mut text = format!(
        "Synch sync diagnostics\npluginVersion={}\nentries={}",
        format_value(&Detail::Text(version.into())),
        records.len()
    );
    if !records.is_empty() {
        text.push('\n');
        for record in records {
            text.push('\n');
            text.push_str(&line(record));
        }
    }
    text
}

#[cfg(test)]
mod tests;

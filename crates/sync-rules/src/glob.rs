use std::{collections::HashSet, fmt};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GlobError {
    Empty,
    Backslash,
    ControlCharacter,
    EmptySegment,
    RelativeSegment,
    InvalidDoubleStar,
    UnbalancedBrackets,
    EmptyBrackets,
    UnbalancedBraces,
    EmptyBraces,
}

impl GlobError {
    pub fn message(&self) -> &'static str {
        match self {
            Self::Empty => "Pattern cannot be empty.",
            Self::Backslash => "Use forward slashes (/) instead of backslashes (\\).",
            Self::ControlCharacter => "Pattern contains invalid control characters.",
            Self::EmptySegment => "Pattern cannot contain empty path segments (//).",
            Self::RelativeSegment => "Pattern cannot contain '.' or '..' path segments.",
            Self::InvalidDoubleStar => {
                "'**' must be used as a complete path segment (for example, 'exports/**' or '**/tmp')."
            }
            Self::UnbalancedBrackets => "Pattern has unbalanced '[' or ']' brackets.",
            Self::EmptyBrackets => "Pattern cannot contain empty '[]' brackets.",
            Self::UnbalancedBraces => "Pattern has unbalanced '{' or '}' braces.",
            Self::EmptyBraces => "Pattern cannot contain empty '{}' braces.",
        }
    }
}

impl fmt::Display for GlobError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for GlobError {}

/// Normalize and validate a single glob ignore pattern.
///
/// Supported wildcards:
/// - `*`: matches zero or more characters within a single path segment.
/// - `**`: matches zero or more complete path segments.
/// - `?`: matches any single character within a path segment.
pub fn validate_pattern(raw: &str) -> Result<String, GlobError> {
    let trimmed = sync_platform::trim_js(raw);
    if trimmed.is_empty() {
        return Err(GlobError::Empty);
    }
    if trimmed.contains('\\') {
        return Err(GlobError::Backslash);
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(GlobError::ControlCharacter);
    }

    let stripped = trimmed.strip_prefix('/').unwrap_or(trimmed);
    if stripped.is_empty() {
        return Err(GlobError::Empty);
    }

    // Check balanced brackets and braces without enabling regex backtracking.
    check_balanced(
        stripped,
        '[',
        ']',
        GlobError::UnbalancedBrackets,
        GlobError::EmptyBrackets,
    )?;
    check_balanced(
        stripped,
        '{',
        '}',
        GlobError::UnbalancedBraces,
        GlobError::EmptyBraces,
    )?;

    // Treat a single trailing slash (e.g. `exports/`) as matching everything under it (`exports/**`).
    let normalized = if let Some(prefix) = stripped.strip_suffix('/') {
        if prefix.is_empty() || prefix.ends_with('/') {
            return Err(GlobError::EmptySegment);
        }
        if prefix == "**" || prefix.ends_with("/**") {
            prefix.to_owned()
        } else {
            format!("{prefix}/**")
        }
    } else {
        stripped.to_owned()
    };

    for segment in normalized.split('/') {
        if segment.is_empty() {
            return Err(GlobError::EmptySegment);
        }
        if segment == "." || segment == ".." {
            return Err(GlobError::RelativeSegment);
        }
        if segment.contains("**") && segment != "**" {
            return Err(GlobError::InvalidDoubleStar);
        }
    }

    // A leading slash is significant for a basename-only pattern. Other
    // patterns already match from the vault root.
    if trimmed.starts_with('/') && !normalized.contains('/') {
        return Ok(format!("/{normalized}"));
    }
    Ok(normalized)
}

fn check_balanced(
    input: &str,
    open: char,
    close: char,
    unbalanced: GlobError,
    empty: GlobError,
) -> Result<(), GlobError> {
    let mut depth = 0usize;
    let mut prev_was_open = false;
    for ch in input.chars() {
        if ch == open {
            depth += 1;
            prev_was_open = true;
        } else if ch == close {
            if depth == 0 {
                return Err(unbalanced);
            }
            if prev_was_open {
                return Err(empty);
            }
            depth -= 1;
            prev_was_open = false;
        } else {
            prev_was_open = false;
        }
    }
    if depth != 0 {
        return Err(unbalanced);
    }
    Ok(())
}

/// Normalize a list of stored glob patterns, dropping invalid entries and
/// deduplicating while preserving order.
pub fn normalize_patterns(entries: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for entry in entries {
        if let Ok(normalized) = validate_pattern(entry)
            && seen.insert(normalized.clone())
        {
            result.push(normalized);
        }
    }
    result
}

/// Match a normalized vault-relative path against a normalized glob pattern in
/// bounded iterative time without recursive backtracking.
///
/// - Patterns without `/` match the file's basename at any depth (e.g. `*.tmp`
///   matches `draft.tmp` and `notes/draft.tmp`).
/// - Patterns containing `/` or starting with `/` match from the vault root.
///   A leading slash lets `/note.md` match only the root file.
/// - Patterns containing `/` are anchored to the vault root and match the full
///   normalized path (e.g. `exports/**` matches `exports/report.pdf` and
///   `exports/2024/summary.md`).
pub fn matches_pattern(path: &str, pattern: &str) -> bool {
    if path.is_empty() || pattern.is_empty() {
        return false;
    }
    if let Some(anchored) = pattern.strip_prefix('/') {
        return match_segments(
            &path.split('/').collect::<Vec<_>>(),
            &anchored.split('/').collect::<Vec<_>>(),
        );
    }
    if !pattern.contains('/') {
        let base = path.rsplit('/').next().unwrap_or(path);
        return match_segment(base, pattern);
    }
    let path_segments: Vec<&str> = path.split('/').collect();
    let pat_segments: Vec<&str> = pattern.split('/').collect();
    match_segments(&path_segments, &pat_segments)
}

/// Iterative segment matcher supporting `**` with one retry position.
fn match_segments(path: &[&str], pat: &[&str]) -> bool {
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pat: Option<usize> = None;
    let mut star_path = 0usize;

    while ti < path.len() {
        if pi < pat.len() && pat[pi] == "**" {
            star_pat = Some(pi);
            pi += 1;
            star_path = ti;
        } else if pi < pat.len() && match_segment(path[ti], pat[pi]) {
            pi += 1;
            ti += 1;
        } else if let Some(sp) = star_pat {
            pi = sp + 1;
            star_path += 1;
            ti = star_path;
        } else {
            return false;
        }
    }

    while pi < pat.len() && pat[pi] == "**" {
        pi += 1;
    }
    pi == pat.len()
}

/// Iterative single-segment matcher supporting `*` and `?`.
fn match_segment(text: &str, pattern: &str) -> bool {
    let t: Vec<char> = text.chars().collect();
    let p: Vec<char> = pattern.chars().collect();
    let (mut ti, mut pi) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            ti += 1;
            pi += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_ti = ti;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }

    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

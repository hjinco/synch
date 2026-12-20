use super::*;

#[test]
fn glob_wildcards_match_basename_and_anchored_paths() {
    assert!(matches_pattern("draft.tmp", "*.tmp"));
    assert!(matches_pattern("notes/sub/draft.tmp", "*.tmp"));
    assert!(!matches_pattern("notes/draft.tmp.md", "*.tmp"));

    assert!(matches_pattern("exports/report.pdf", "exports/**"));
    assert!(matches_pattern("exports/2024/summary.md", "exports/**"));
    assert!(!matches_pattern("other/exports/report.pdf", "exports/**"));

    assert!(matches_pattern("temp/a.md", "**/temp/**"));
    assert!(matches_pattern("a/b/temp/c/d.md", "**/temp/**"));
    assert!(!matches_pattern("a/temporary/c.md", "**/temp/**"));

    assert!(matches_pattern("note-1.md", "note-?.md"));
    assert!(!matches_pattern("note-12.md", "note-?.md"));
    assert!(!matches_pattern("note-/.md", "note-?.md"));

    assert!(matches_pattern("notes/scratch.md", "notes/scratch.md"));
    assert!(!matches_pattern("other/notes/scratch.md", "notes/scratch.md"));
}

#[test]
fn glob_validation_rejects_invalid_patterns_and_accepts_valid_ones() {
    assert_eq!(validate_pattern(" *.tmp "), Ok("*.tmp".into()));
    assert_eq!(validate_pattern("/exports/**"), Ok("exports/**".into()));
    assert_eq!(validate_pattern("exports/"), Ok("exports/**".into()));
    assert_eq!(
        validate_pattern("notes/note [draft].md"),
        Ok("notes/note [draft].md".into())
    );

    assert_eq!(validate_pattern("   "), Err(GlobError::Empty));
    assert_eq!(validate_pattern("foo\\bar"), Err(GlobError::Backslash));
    assert_eq!(validate_pattern("a//b"), Err(GlobError::EmptySegment));
    assert_eq!(validate_pattern("../secret.md"), Err(GlobError::RelativeSegment));
    assert_eq!(validate_pattern("a/./b.md"), Err(GlobError::RelativeSegment));
    assert_eq!(validate_pattern("a/***"), Err(GlobError::InvalidDoubleStar));
    assert_eq!(validate_pattern("foo**bar"), Err(GlobError::InvalidDoubleStar));
    assert_eq!(validate_pattern("foo[bar"), Err(GlobError::UnbalancedBrackets));
    assert_eq!(validate_pattern("foo[]"), Err(GlobError::EmptyBrackets));
    assert_eq!(validate_pattern("foo{bar"), Err(GlobError::UnbalancedBraces));
    assert_eq!(validate_pattern("foo{}"), Err(GlobError::EmptyBraces));
}

#[test]
fn glob_matching_runs_in_linear_time_without_backtracking() {
    let pathological_pattern = "a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b";
    let long_input = "a".repeat(20_000);
    assert!(!matches_pattern(&long_input, pathological_pattern));

    let seg_pattern = "**/a/**/a/**/a/**/a/**/b";
    let long_segments = vec!["a"; 1_000].join("/");
    assert!(!matches_pattern(&long_segments, seg_pattern));
}

#[test]
fn excluded_patterns_filter_normal_files_without_overriding_reserved_paths() {
    let mut path_rules = rules();
    path_rules.file_rules.include_other_files = true;
    path_rules.file_rules.excluded_patterns = vec!["*.tmp".into(), "exports/**".into()];

    assert!(!path_rules.included("draft.tmp"));
    assert!(!path_rules.included("notes/draft.tmp"));
    assert!(!path_rules.included("exports/report.pdf"));
    assert!(!path_rules.included("exports/2024/summary.md"));
    assert!(path_rules.included("notes/summary.md"));

    // Reserved paths remain never-sync regardless of patterns.
    assert!(!path_rules.included(".git/HEAD"));
    assert!(!path_rules.included(".synch/state.db"));
    assert!(!path_rules.included(".trash/deleted.md"));
    assert!(!path_rules.included("node_modules/pkg/index.js"));
}

#[test]
fn max_file_size_cap_checks_byte_boundaries() {
    let mut file_rules = FileRules::default();
    assert_eq!(file_rules.max_file_size_bytes(), None);
    assert!(!file_rules.exceeds_max_file_size(u64::MAX));

    file_rules.max_file_size_mb = Some(25.0);
    let limit = 25 * 1024 * 1024;
    assert_eq!(file_rules.max_file_size_bytes(), Some(limit));
    assert!(!file_rules.exceeds_max_file_size(limit));
    assert!(file_rules.exceeds_max_file_size(limit + 1));
}

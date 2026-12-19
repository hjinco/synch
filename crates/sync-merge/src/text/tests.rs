use crate::{MergeFailure, MergeStrategy};

fn merge(base: &str, local: &str, remote: &str) -> Option<String> {
    super::merge_text3(base, local, remote).ok()
}

#[test]
fn independent_edits_and_shared_insertions() {
    assert_eq!(
        merge(
            "Title\n\noriginal line\n",
            "Title\n\nlocal line\n",
            "Remote title\n\noriginal line\n"
        )
        .as_deref(),
        Some("Remote title\n\nlocal line\n")
    );
    assert_eq!(
        merge("a\nb\n", "new\na\nB\n", "new\na\nb\n").as_deref(),
        Some("new\na\nB\n")
    );
    assert_eq!(
        MergeStrategy::Text.merge(b"one\n", b"local\n", b"remote\n"),
        Err(MergeFailure::Conflict)
    );
}

#[test]
fn unicode_separators_split_edits_without_changing_the_original_bytes() {
    for separator in ['\u{2028}', '\u{2029}'] {
        let base = format!("a{separator}b\n");
        let local = format!("A{separator}b\n");
        let remote = format!("a{separator}B\n");
        assert_eq!(
            merge(&base, &local, &remote),
            Some(format!("A{separator}B\n"))
        );
    }
}

#[test]
fn tied_alignments_consume_the_base_line_first() {
    assert_eq!(merge("a\nb\n", "b\na\n", "b\n").as_deref(), Some("b\na\n"));
}

#[test]
fn unilateral_bom_changes_are_independent_of_first_line_edits() {
    let b = "\u{feff}";
    for (base, local, remote, expected) in [
        ("", b, "", b),
        ("", "", b, b),
        (b, "", b, ""),
        (b, b, "", ""),
    ] {
        assert_eq!(
            merge(
                &format!("{base}one\n"),
                &format!("{local}intro\none\n"),
                &format!("{remote}ONE\n")
            ),
            Some(format!("{expected}intro\nONE\n"))
        );
    }
}

#[test]
fn crlf_counts_once_at_the_exact_cell_limit() {
    let base = format!("first\r\n{}", "a\r\n".repeat(998));
    let local = format!("{base}{}", "b\r\n".repeat(1000));
    let remote = base.replace("first", "edited");
    assert_eq!(
        merge(&base, &local, &remote),
        Some(local.replace("first", "edited"))
    );
    assert_eq!(
        MergeStrategy::Text.merge(
            base.as_bytes(),
            remote.as_bytes(),
            (local + "last").as_bytes()
        ),
        Err(MergeFailure::Capacity)
    );
}

#[test]
fn scratch_budget_caps_line_descriptors_even_for_large_inputs() {
    let cells = super::MAX_LCS_CELLS as u64;
    let table = cells * size_of::<u32>() as u64;
    let line = size_of::<&str>() as u64;
    let strategy = MergeStrategy::Text;
    assert_eq!(strategy.scratch_bytes(0), table);
    assert_eq!(strategy.scratch_bytes(1), table + line);
    assert_eq!(strategy.scratch_bytes(u64::MAX), table + 2 * cells * line);
}

#[test]
fn reject_oversized_and_wasm32_overflow_tables_but_keep_exact_matches() {
    let base = "a\n".repeat(2000);
    assert_eq!(
        merge(&base, &format!("{base}local\n"), &format!("remote\n{base}")),
        None
    );
    assert_eq!(merge(&"a\n".repeat(65535), &"b\n".repeat(65535), "c"), None);
    let text = "x\n".repeat(10001);
    assert_eq!(merge("base\n", &text, &text), Some(text));
}

#[test]
fn invalid_utf8_never_reaches_even_the_exact_match_fast_path() {
    for inputs in [[255, 1, 1], [1, 255, 1], [1, 1, 255]] {
        let [a, b, c] = inputs;
        assert_eq!(
            MergeStrategy::Text.merge(&[a], &[b], &[c]),
            Err(MergeFailure::Conflict)
        );
    }
    assert_eq!(MergeStrategy::Text.merge(b"note", b"", b"note"), Ok(vec![]));
    let bom = b"\xef\xbb\xbf";
    assert_eq!(MergeStrategy::Text.merge(b"", bom, b""), Ok(bom.to_vec()));
}

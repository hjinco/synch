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
    assert_eq!(merge("one\n", "local\n", "remote\n"), None);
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
    assert_eq!(merge(&base, &remote, &(local + "last")), None);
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

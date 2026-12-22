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
    assert_eq!(
        merge("x\na\nb\ny\n", "x\nb\na\ny\n", "x\nb\ny\n").as_deref(),
        Some("x\nb\na\ny\n")
    );
    assert_eq!(
        merge("a\nb\na\n", "b\na\nb\n", "b\na\n").as_deref(),
        Some("b\na\nb\n")
    );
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
fn crlf_counts_once_at_the_exact_edit_distance_limit() {
    let base = format!("first\r\n{}", "a\r\n".repeat(998));
    let local = format!("{base}{}", "b\r\n".repeat(super::MAX_EDIT_DISTANCE));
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
fn scratch_budget_reflects_linear_frontiers_and_bounded_line_descriptors() {
    let max_lines = 3 * super::MAX_LINES as u64;
    let max_edits = super::MAX_EDIT_DISTANCE as u64;
    let max_d = max_edits.div_ceil(2);
    let line = size_of::<&str>() as u64;
    let u32_size = size_of::<u32>() as u64;
    let repl = size_of::<super::Replacement<'_>>() as u64;
    let strategy = MergeStrategy::Text;

    assert_eq!(strategy.scratch_bytes(0), 0);
    assert_eq!(
        strategy.scratch_bytes(1),
        line + 2 * 3 * u32_size + 2 * repl
    );
    assert_eq!(
        strategy.scratch_bytes(u64::MAX),
        max_lines * line + 2 * (2 * max_d + 1) * u32_size + 2 * max_edits * repl
    );
    // Typical ~10 KB note (30 KB across base/local/remote) stays well under 1 MB.
    assert!(strategy.scratch_bytes(30_000) < 1_000_000);
}

#[test]
fn reject_oversized_edit_distance_and_line_counts_but_keep_exact_matches() {
    // Exceeds MAX_EDIT_DISTANCE even though line counts are well below MAX_LINES.
    let disjoint_base = "a\n".repeat(super::MAX_EDIT_DISTANCE / 2 + 1);
    let disjoint_local = "b\n".repeat(super::MAX_EDIT_DISTANCE / 2 + 1);
    assert_eq!(
        MergeStrategy::Text.merge(disjoint_base.as_bytes(), disjoint_local.as_bytes(), b"c"),
        Err(MergeFailure::Capacity)
    );
    // Large inputs with extreme divergence are rejected without wasm32 overflow.
    assert_eq!(
        merge(&"a\n".repeat(65_535), &"b\n".repeat(65_535), "c"),
        None
    );
    // Exceeds MAX_LINES before allocating line vectors.
    let too_many_lines = "a\n".repeat(super::MAX_LINES + 1);
    assert_eq!(
        MergeStrategy::Text.merge(
            too_many_lines.as_bytes(),
            format!("{too_many_lines}local\n").as_bytes(),
            format!("remote\n{too_many_lines}").as_bytes(),
        ),
        Err(MergeFailure::Capacity)
    );
    // Exact-match fast path bypasses line counting and diffing.
    let text = "x\n".repeat(super::MAX_LINES + 10);
    assert_eq!(merge("base\n", &text, &text), Some(text));
}

#[test]
fn five_thousand_line_notes_merge_cleanly_across_edit_patterns() {
    let base_lines: Vec<String> = (0..5_000)
        .map(|i| format!("Line {i:05}: The quick brown fox jumps over the lazy dog.\n"))
        .collect();
    let base: String = base_lines.concat();

    // 1. Localized middle edits.
    {
        let mut local_lines = base_lines.clone();
        let mut remote_lines = base_lines.clone();
        local_lines[2_499] = "Line 02499: LOCAL MID EDIT.\n".to_string();
        remote_lines[2_501] = "Line 02501: REMOTE MID EDIT.\n".to_string();
        let mut expected_lines = base_lines.clone();
        expected_lines[2_499] = local_lines[2_499].clone();
        expected_lines[2_501] = remote_lines[2_501].clone();
        assert_eq!(
            merge(&base, &local_lines.concat(), &remote_lines.concat()),
            Some(expected_lines.concat())
        );
    }

    // 2. Top-and-bottom edits across variants.
    {
        let mut local_lines = base_lines.clone();
        let mut remote_lines = base_lines.clone();
        local_lines[0] = "Line 00000: LOCAL TOP EDIT.\n".to_string();
        remote_lines[4_999] = "Line 04999: REMOTE BOTTOM EDIT.\n".to_string();
        let mut expected_lines = base_lines.clone();
        expected_lines[0] = local_lines[0].clone();
        expected_lines[4_999] = remote_lines[4_999].clone();
        assert_eq!(
            merge(&base, &local_lines.concat(), &remote_lines.concat()),
            Some(expected_lines.concat())
        );
    }

    // 3. Top-and-bottom edits within one variant, middle edit in the other.
    {
        let mut local_lines = base_lines.clone();
        let mut remote_lines = base_lines.clone();
        local_lines[0] = "Line 00000: LOCAL TOP EDIT.\n".to_string();
        local_lines[4_999] = "Line 04999: LOCAL BOTTOM EDIT.\n".to_string();
        remote_lines[2_500] = "Line 02500: REMOTE MID EDIT.\n".to_string();
        let mut expected_lines = base_lines.clone();
        expected_lines[0] = local_lines[0].clone();
        expected_lines[2_500] = remote_lines[2_500].clone();
        expected_lines[4_999] = local_lines[4_999].clone();
        assert_eq!(
            merge(&base, &local_lines.concat(), &remote_lines.concat()),
            Some(expected_lines.concat())
        );
    }
}

fn reference_lcs_diff<'a>(base: &[&str], variant: &'a [&'a str]) -> Vec<super::Replacement<'a>> {
    let width = variant.len() + 1;
    let mut lcs = vec![0u32; (base.len() + 1) * width];
    for i in (0..base.len()).rev() {
        for j in (0..variant.len()).rev() {
            let cell = i * width + j;
            lcs[cell] = if base[i] == variant[j] {
                lcs[cell + width + 1] + 1
            } else {
                lcs[cell + width].max(lcs[cell + 1])
            };
        }
    }
    let mut changes = Vec::new();
    let (mut start, mut other_start) = (0, 0);
    let (mut i, mut j) = (0, 0);
    while i < base.len() && j < variant.len() {
        let cell = i * width + j;
        if base[i] == variant[j] {
            if start != i || other_start != j {
                changes.push(super::Replacement {
                    range: start..i,
                    lines: &variant[other_start..j],
                });
            }
            i += 1;
            j += 1;
            start = i;
            other_start = j;
        } else if lcs[cell + width] >= lcs[cell + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    if start != base.len() || other_start != variant.len() {
        changes.push(super::Replacement {
            range: start..base.len(),
            lines: &variant[other_start..],
        });
    }
    changes
}

fn reference_merge_text3(base: &str, local: &str, remote: &str) -> Result<String, MergeFailure> {
    use MergeFailure::Conflict;
    let bom = if local.starts_with(super::BOM) == base.starts_with(super::BOM) {
        remote.starts_with(super::BOM)
    } else {
        local.starts_with(super::BOM)
    };
    let [base, local, remote] =
        [base, local, remote].map(|s| s.strip_prefix(super::BOM).unwrap_or(s));
    let mut output = String::new();
    if bom {
        output.push(super::BOM);
    }
    if local == remote || base == remote {
        output.push_str(local);
    } else if base == local {
        output.push_str(remote);
    } else {
        let [base, local, remote] =
            [base, local, remote].map(|text| super::lines(text).collect::<Vec<_>>());
        let left = reference_lcs_diff(&base, &local);
        let right = reference_lcs_diff(&base, &remote);
        let mut left = left.iter().peekable();
        let mut right = right.iter().peekable();
        let mut cursor = 0;
        loop {
            let next = match (left.peek(), right.peek()) {
                (None, None) => break,
                (Some(a), Some(b)) if a.range == b.range => {
                    if a.lines != b.lines {
                        return Err(Conflict);
                    }
                    right.next();
                    left.next().ok_or(Conflict)?
                }
                (Some(a), Some(b)) if a.range.end <= b.range.start => {
                    left.next().ok_or(Conflict)?
                }
                (Some(a), Some(b)) if b.range.end <= a.range.start => {
                    right.next().ok_or(Conflict)?
                }
                (Some(_), Some(_)) => return Err(Conflict),
                (Some(_), None) => left.next().ok_or(Conflict)?,
                (None, Some(_)) => right.next().ok_or(Conflict)?,
            };
            output.extend(base[cursor..next.range.start].iter().copied());
            output.extend(next.lines.iter().copied());
            cursor = next.range.end;
        }
        output.extend(base[cursor..].iter().copied());
    }
    Ok(output)
}

fn reference_lcs_len(base: &[&str], variant: &[&str]) -> usize {
    let width = variant.len() + 1;
    let mut lcs = vec![0u32; (base.len() + 1) * width];
    for i in (0..base.len()).rev() {
        for j in (0..variant.len()).rev() {
            let cell = i * width + j;
            lcs[cell] = if base[i] == variant[j] {
                lcs[cell + width + 1] + 1
            } else {
                lcs[cell + width].max(lcs[cell + 1])
            };
        }
    }
    lcs[0] as usize
}

fn has_unique_lcs(base: &[&str], variant: &[&str]) -> bool {
    let n = base.len();
    let m = variant.len();
    let width = m + 1;
    let mut lcs = vec![0u32; (n + 1) * width];
    let mut ways = vec![0u32; (n + 1) * width];
    for i in 0..=n {
        ways[i * width + m] = 1;
    }
    for j in 0..=m {
        ways[n * width + j] = 1;
    }
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            let cell = i * width + j;
            let diag = if base[i] == variant[j] {
                Some(lcs[cell + width + 1] + 1)
            } else {
                None
            };
            let down = lcs[cell + width];
            let right = lcs[cell + 1];
            let best = down.max(right).max(diag.unwrap_or(0));
            lcs[cell] = best;
            let mut count = 0u32;
            if diag == Some(best) {
                count = count.saturating_add(ways[cell + width + 1]);
            }
            if down == best {
                count = count.saturating_add(ways[cell + width]);
            }
            if right == best {
                count = count.saturating_add(ways[cell + 1]);
            }
            ways[cell] = count;
        }
    }
    ways[0] == 1
}

#[test]
fn line_splitting_preserves_mixed_terminators_and_three_byte_utf8() {
    let text = "a\r\nb\rc\nd\u{2028}e\u{2029}f—g€h\r\r\ni";
    let got: Vec<&str> = super::lines(text).collect();
    assert_eq!(
        got,
        vec![
            "a\r\n",
            "b\r",
            "c\n",
            "d\u{2028}",
            "e\u{2029}",
            "f—g€h\r",
            "\r\n",
            "i",
        ]
    );
    assert_eq!(super::lines("").count(), 0);
}

#[test]
fn edit_distance_boundary_accepts_max_and_rejects_max_plus_one() {
    let half = super::MAX_EDIT_DISTANCE / 2;
    let base = "a\n".repeat(half);
    let exact_max = "b\n".repeat(half);
    let remote = base.clone();
    // Exact MAX_EDIT_DISTANCE (half deletions + half insertions) succeeds.
    assert_eq!(merge(&base, &exact_max, &remote), Some(exact_max.clone()));
    // MAX_EDIT_DISTANCE + 1 fails with Capacity.
    let over_by_one = format!("{exact_max}b\n");
    assert_eq!(
        MergeStrategy::Text.merge(base.as_bytes(), over_by_one.as_bytes(), b"c\n"),
        Err(MergeFailure::Capacity)
    );
}

#[test]
fn randomized_myers_diff_is_optimal_and_round_trips() {
    let mut state: u64 = 0x517c_c1b7_2722_0a95;
    let mut next_u64 = || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    let alphabet = ["a\n", "b\n", "c\n", "d\n"];
    let gen_lines = |rng: &mut dyn FnMut() -> u64| -> Vec<&'static str> {
        let len = (rng() % 12) as usize;
        (0..len)
            .map(|_| alphabet[(rng() as usize) % alphabet.len()])
            .collect()
    };

    for case in 0..2_000 {
        let base = gen_lines(&mut next_u64);
        let variant = gen_lines(&mut next_u64);
        let changes = super::diff(&base, &variant).expect("small inputs fit within capacity");

        // Verify hunk invariants and exact reconstruction of variant from base.
        let mut rebuilt = Vec::new();
        let mut cursor = 0;
        let mut edits = 0;
        for (idx, repl) in changes.iter().enumerate() {
            assert!(
                !repl.range.is_empty() || !repl.lines.is_empty(),
                "empty replacement in case {case}"
            );
            assert!(
                repl.range.start >= cursor && repl.range.end <= base.len(),
                "out-of-order replacement in case {case}"
            );
            if idx > 0 {
                assert!(
                    repl.range.start > cursor,
                    "uncoalesced adjacent replacement in case {case}"
                );
            }
            rebuilt.extend_from_slice(&base[cursor..repl.range.start]);
            rebuilt.extend_from_slice(repl.lines);
            edits += repl.range.len() + repl.lines.len();
            cursor = repl.range.end;
        }
        rebuilt.extend_from_slice(&base[cursor..]);
        assert_eq!(rebuilt, variant, "round-trip mismatch in case {case}");

        let expected_edits = base.len() + variant.len() - 2 * reference_lcs_len(&base, &variant);
        assert_eq!(
            edits, expected_edits,
            "non-optimal edit distance in case {case}"
        );
    }
}

#[test]
fn randomized_equivalence_with_reference_lcs_on_small_inputs() {
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut next_u64 = || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        state
    };
    let alphabet = ["a\n", "b\n", "c\n", "d\n", "e\n", "f\n"];
    let gen_doc = |rng: &mut dyn FnMut() -> u64| {
        let len = (rng() % 10) as usize;
        let mut s = String::new();
        for _ in 0..len {
            s.push_str(alphabet[(rng() as usize) % alphabet.len()]);
        }
        s
    };

    let mut compared = 0;
    for case in 0..4_000 {
        let base = gen_doc(&mut next_u64);
        let local = gen_doc(&mut next_u64);
        let remote = gen_doc(&mut next_u64);
        let base_lines: Vec<_> = super::lines(&base).collect();
        let local_lines: Vec<_> = super::lines(&local).collect();
        let remote_lines: Vec<_> = super::lines(&remote).collect();
        if has_unique_lcs(&base_lines, &local_lines) && has_unique_lcs(&base_lines, &remote_lines) {
            let got = super::merge_text3(&base, &local, &remote);
            let expected = reference_merge_text3(&base, &local, &remote);
            assert_eq!(
                got, expected,
                "mismatch on case {case}:\nbase={base:?}\nlocal={local:?}\nremote={remote:?}"
            );
            compared += 1;
        }
    }
    assert!(
        compared > 500,
        "expected substantial unique-LCS coverage, got {compared}"
    );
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

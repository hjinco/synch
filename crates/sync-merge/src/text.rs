use super::MergeFailure;
use std::ops::Range;

const BOM: char = '\u{feff}';
const MAX_LCS_CELLS: usize = 2_000_000;

// One table at a time. Even a one-byte newline can take an entire
// slice descriptor. The two grid bounds also cap the total line count.
pub(super) fn scratch_bytes(input_bytes: u64) -> u64 {
    let lines = input_bytes.min(2 * MAX_LCS_CELLS as u64);
    (MAX_LCS_CELLS * size_of::<u32>()) as u64 + lines * size_of::<&str>() as u64
}

/// Invalid UTF-8 falls back to the conflict policy. Preserve BOMs as content.
pub(super) fn merge(base: &[u8], local: &[u8], remote: &[u8]) -> Result<Vec<u8>, MergeFailure> {
    let [Ok(base), Ok(local), Ok(remote)] = [base, local, remote].map(std::str::from_utf8) else {
        return Err(MergeFailure::Conflict);
    };
    merge_text3(base, local, remote).map(String::into_bytes)
}

fn merge_text3(base: &str, local: &str, remote: &str) -> Result<String, MergeFailure> {
    use MergeFailure::Conflict;
    // Moving the BOM to a newly inserted first line is not an edit to the old line.
    let bom = if local.starts_with(BOM) == base.starts_with(BOM) {
        remote.starts_with(BOM)
    } else {
        local.starts_with(BOM)
    };
    let [base, local, remote] = [base, local, remote].map(|s| s.strip_prefix(BOM).unwrap_or(s));
    let mut output = String::new();
    if bom {
        output.push(BOM);
    }
    if local == remote || base == remote {
        output.push_str(local);
    } else if base == local {
        output.push_str(remote);
    } else {
        // Wasm retains its peak memory. Check both tables before allocating line vectors.
        // Each dimension includes an empty prefix. Division avoids wasm32 overflow.
        let rows = line_count_below(base, MAX_LCS_CELLS)? + 1;
        let max_columns = MAX_LCS_CELLS / rows;
        let local_len = line_count_below(local, max_columns)?;
        let remote_len = line_count_below(remote, max_columns)?;
        let [base, local, remote] = [(base, rows - 1), (local, local_len), (remote, remote_len)]
            .map(|(text, len)| {
                let mut parts = Vec::with_capacity(len);
                parts.extend(lines(text));
                parts
            });
        let left = diff(&base, &local);
        let right = diff(&base, &remote);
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

fn line_count_below(text: &str, limit: usize) -> Result<usize, MergeFailure> {
    let count = lines(text).take(limit).count();
    (count < limit)
        .then_some(count)
        .ok_or(MergeFailure::Capacity)
}

// Keep each terminator, including CRLF as one unit, so unchanged text round-trips.
fn lines(text: &str) -> impl Iterator<Item = &str> {
    let ends = text
        .match_indices(['\r', '\n', '\u{2028}', '\u{2029}'])
        .filter_map(|(index, separator)| {
            let end = index + separator.len();
            (separator != "\r" || !text[end..].starts_with('\n')).then_some(end)
        });
    let mut start = 0;
    ends.chain([text.len()]).filter_map(move |end| {
        let line = &text[start..end];
        start = end;
        (!line.is_empty()).then_some(line)
    })
}

struct Replacement<'a> {
    range: Range<usize>,
    lines: &'a [&'a str],
}

fn diff<'a>(base: &[&str], variant: &'a [&'a str]) -> Vec<Replacement<'a>> {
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

    // Each gap between matching lines is a single replacement.
    let mut changes = Vec::new();
    let (mut start, mut other_start) = (0, 0);
    let (mut i, mut j) = (0, 0);
    while i < base.len() && j < variant.len() {
        let cell = i * width + j;
        if base[i] == variant[j] {
            if start != i || other_start != j {
                changes.push(Replacement {
                    range: start..i,
                    lines: &variant[other_start..j],
                });
            }
            i += 1;
            j += 1;
            start = i;
            other_start = j;
        } else if lcs[cell + width] >= lcs[cell + 1] {
            // Consume the base line first on ties to preserve repeated-line alignment.
            i += 1;
        } else {
            j += 1;
        }
    }
    if start != base.len() || other_start != variant.len() {
        changes.push(Replacement {
            range: start..base.len(),
            lines: &variant[other_start..],
        });
    }
    changes
}

#[cfg(test)]
mod tests;

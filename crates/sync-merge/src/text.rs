use super::MergeFailure;
use std::ops::Range;

const BOM: char = '\u{feff}';
const MAX_LINES: usize = 250_000;
const MAX_EDIT_DISTANCE: usize = 4_096;
// Preserve the old work budget for highly asymmetric inputs.
const LEGACY_CELLS: usize = 2_000_000;

// Both hunk lists survive the second diff. The Myers frontier and the
// reconstruction row (indexed by the shorter input) are used sequentially.
pub(super) fn scratch_bytes(input_bytes: u64) -> u64 {
    if input_bytes == 0 {
        return 0;
    }
    let lines = input_bytes.min(3 * MAX_LINES as u64);
    let edits = input_bytes.min(MAX_EDIT_DISTANCE as u64);
    let frontier = (2 * edits + 1) * size_of::<usize>() as u64;
    let row = edits.min(input_bytes / 2) + 1;
    let replacements = 2 * edits.max(4).next_power_of_two() * size_of::<Replacement<'_>>() as u64;
    lines * size_of::<&str>() as u64 + frontier.max(row * size_of::<Cell>() as u64) + replacements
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
    let mut output =
        String::with_capacity(local.len().max(remote.len()) + usize::from(bom) * BOM.len_utf8());
    if bom {
        output.push(BOM);
    }
    if local == remote || base == remote {
        output.push_str(local);
    } else if base == local {
        output.push_str(remote);
    } else {
        // Wasm retains its peak memory. Check line counts before allocating line vectors.
        let base_len = line_count_at_most(base, MAX_LINES)?;
        let local_len = line_count_at_most(local, MAX_LINES)?;
        let remote_len = line_count_at_most(remote, MAX_LINES)?;
        let [base, local, remote] = [(base, base_len), (local, local_len), (remote, remote_len)]
            .map(|(text, len)| {
                let mut parts = Vec::with_capacity(len);
                parts.extend(lines(text));
                parts
            });
        let left = diff(&base, &local)?;
        let right = diff(&base, &remote)?;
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

fn line_count_at_most(text: &str, limit: usize) -> Result<usize, MergeFailure> {
    let count = lines(text).take(limit.saturating_add(1)).count();
    (count <= limit)
        .then_some(count)
        .ok_or(MergeFailure::Capacity)
}

#[inline]
fn has_byte(word: u64, byte: u8) -> bool {
    let x = word ^ u64::from_ne_bytes([byte; 8]);
    (x.wrapping_sub(0x0101_0101_0101_0101) & !x & 0x8080_8080_8080_8080) != 0
}

fn find_line_end(bytes: &[u8], start: usize) -> usize {
    let mut i = start;
    while i + 8 <= bytes.len() {
        let word = u64::from_ne_bytes(bytes[i..i + 8].try_into().unwrap());
        if !has_byte(word, b'\n') && !has_byte(word, b'\r') && !has_byte(word, 0xE2) {
            i += 8;
            continue;
        }
        break;
    }
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => return i + 1,
            b'\r' => {
                return if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    i + 2
                } else {
                    i + 1
                };
            }
            0xE2 if i + 2 < bytes.len()
                && bytes[i + 1] == 0x80
                && matches!(bytes[i + 2], 0xA8 | 0xA9) =>
            {
                return i + 3;
            }
            _ => i += 1,
        }
    }
    bytes.len()
}

// Keep each terminator, including CRLF as one unit, so unchanged text round-trips.
fn lines(text: &str) -> impl Iterator<Item = &str> {
    struct Lines<'a> {
        text: &'a str,
        pos: usize,
    }

    impl<'a> Iterator for Lines<'a> {
        type Item = &'a str;

        fn next(&mut self) -> Option<&'a str> {
            let start = self.pos;
            if start >= self.text.len() {
                return None;
            }
            let end = find_line_end(self.text.as_bytes(), start);
            self.pos = end;
            Some(&self.text[start..end])
        }
    }

    Lines { text, pos: 0 }
}

struct Replacement<'a> {
    range: Range<usize>,
    lines: &'a [&'a str],
}

struct DiffCollector<'a> {
    variant: &'a [&'a str],
    changes: Vec<Replacement<'a>>,
    last_variant_start: usize,
    last_variant_end: usize,
}

impl<'a> DiffCollector<'a> {
    fn new(variant: &'a [&'a str]) -> Self {
        Self {
            variant,
            changes: Vec::new(),
            last_variant_start: 0,
            last_variant_end: 0,
        }
    }

    // Coalesce adjacent edits so each gap between matching lines is a single replacement.
    fn push(&mut self, base_range: Range<usize>, variant_range: Range<usize>) {
        if base_range.is_empty() && variant_range.is_empty() {
            return;
        }
        if let Some(last) = self.changes.last_mut()
            && last.range.end == base_range.start
            && self.last_variant_end == variant_range.start
        {
            last.range.end = base_range.end;
            self.last_variant_end = variant_range.end;
            last.lines = &self.variant[self.last_variant_start..self.last_variant_end];
            return;
        }
        self.last_variant_start = variant_range.start;
        self.last_variant_end = variant_range.end;
        self.changes.push(Replacement {
            range: base_range,
            lines: &self.variant[variant_range],
        });
    }
}

fn diff<'a>(base: &[&str], variant: &'a [&'a str]) -> Result<Vec<Replacement<'a>>, MergeFailure> {
    let mut collector = DiffCollector::new(variant);
    // A common suffix may also match earlier repeated lines. Only the prefix is forced.
    let prefix = base.iter().zip(variant).take_while(|(a, b)| a == b).count();
    let (base, variant) = (&base[prefix..], &variant[prefix..]);
    let (n, m) = (base.len(), variant.len());
    let fits_legacy = n < LEGACY_CELLS / (m + 1);
    let distance = if n == 0 || m == 0 {
        collector.push(prefix..prefix + n, prefix..prefix + m);
        return Ok(collector.changes);
    } else if n + m > MAX_EDIT_DISTANCE && fits_legacy {
        // The full rectangle is affordable even if D exceeds the search limit.
        n + m
    } else if n.abs_diff(m) > MAX_EDIT_DISTANCE {
        // Only a pure insertion or deletion can bypass the search limit.
        n.abs_diff(m)
    } else {
        myers_distance(base, variant)?
    };
    if distance == n.abs_diff(m) {
        collector.trace_subsequence(base, variant, prefix)?;
    } else {
        let mut row = vec![Cell::default(); n.min(m).min(distance) + 1];
        collector.trace(base, variant, prefix, prefix, distance, &mut row);
    }
    Ok(collector.changes)
}

// The farthest point on a diagonal determines the distance, but discards
// alternative shortest paths. Never use it to decide which repeated line won.
fn myers_distance(base: &[&str], variant: &[&str]) -> Result<usize, MergeFailure> {
    let limit = MAX_EDIT_DISTANCE.min(base.len() + variant.len());
    let mut frontier = vec![0; 2 * limit + 1];
    for d in 0..=limit {
        for k in (limit - d..=limit + d).step_by(2) {
            let mut x = if d == 0 {
                0
            } else if k == limit - d {
                frontier[k + 1]
            } else if k == limit + d {
                frontier[k - 1] + 1
            } else {
                (frontier[k - 1] + 1).max(frontier[k + 1])
            };
            let mut y = x + limit - k;
            while x < base.len() && y < variant.len() && base[x] == variant[y] {
                x += 1;
                y += 1;
            }
            frontier[k] = x;
            if x == base.len() && y == variant.len() {
                return Ok(d);
            }
        }
    }
    Err(MergeFailure::Capacity)
}

#[derive(Clone, Copy, Default)]
struct Cell {
    cost: usize,
    column: usize,
    remaining: usize,
}

// Propagate the first crossing of the middle row along the canonical
// shortest path. Only diagonals reachable with the available insertions
// and deletions can contribute. A match always wins, then a base deletion.
fn crossing(
    rows: &[&str],
    cols: &[&str],
    distance: usize,
    base_rows: bool,
    row: &mut [Cell],
) -> Cell {
    let (n, m) = (rows.len(), cols.len());
    let down = (distance + n - m) / 2;
    let right = distance - down;
    // Each active band holds at most D + 1 columns. Save the diagonal
    // before overwriting its slot as the band moves left.
    let width = row.len();
    for i in (0..=n).rev() {
        let lo = i.saturating_sub(down);
        let hi = m.min(i + right);
        let mut diagonal = row[(hi + 1) % width];
        for j in (lo..=hi).rev() {
            let below = row[j % width];
            let mut cell = if i == n {
                Cell {
                    cost: m - j,
                    ..Cell::default()
                }
            } else if j == m {
                Cell {
                    cost: below.cost + 1,
                    ..below
                }
            } else if rows[i] == cols[j] {
                diagonal
            } else {
                let can_down = i < j + down;
                let can_right = j < hi;
                let across = row[(j + 1) % width];
                let mut next = if can_down
                    && (!can_right
                        || below.cost < across.cost
                        || (base_rows && below.cost == across.cost))
                {
                    below
                } else {
                    across
                };
                next.cost += 1;
                next
            };
            if i == n / 2 {
                cell.column = j;
                cell.remaining = cell.cost;
            }
            diagonal = below;
            row[j % width] = cell;
        }
    }
    row[0]
}

impl DiffCollector<'_> {
    // If the shorter input is a subsequence, matching its lines at their
    // earliest positions is exactly the base-first path. Only the number
    // of gaps needs a bound, even when one gap spans thousands of lines.
    fn trace_subsequence(
        &mut self,
        base: &[&str],
        variant: &[&str],
        prefix: usize,
    ) -> Result<(), MergeFailure> {
        let deleting = base.len() > variant.len();
        let (long, short) = if deleting {
            (base, variant)
        } else {
            (variant, base)
        };
        let mut start = 0;
        for (j, line) in short.iter().map(Some).chain([None]).enumerate() {
            let end = match line {
                Some(line) => {
                    start
                        + long[start..]
                            .iter()
                            .position(|s| s == line)
                            .ok_or(MergeFailure::Capacity)?
                }
                None => long.len(),
            };
            if start < end {
                if self.changes.len() == MAX_EDIT_DISTANCE {
                    return Err(MergeFailure::Capacity);
                }
                let gap = prefix + start..prefix + end;
                let at = prefix + j..prefix + j;
                if deleting {
                    self.push(gap, at);
                } else {
                    self.push(at, gap);
                }
            }
            start = end + 1;
        }
        Ok(())
    }

    fn trace(
        &mut self,
        base: &[&str],
        variant: &[&str],
        x: usize,
        y: usize,
        distance: usize,
        row: &mut [Cell],
    ) {
        if distance == 0 {
            return;
        }
        let (n, m) = (base.len(), variant.len());
        if n == 0 || m == 0 || (n == 1 && m == 1) {
            if base != variant {
                self.push(x..x + n, y..y + m);
            }
            return;
        }
        let (split, i, j) = if n >= m {
            let split = crossing(base, variant, distance, true, row);
            (split, n / 2, split.column)
        } else {
            let split = crossing(variant, base, distance, false, row);
            (split, split.column, m / 2)
        };
        self.trace(
            &base[..i],
            &variant[..j],
            x,
            y,
            split.cost - split.remaining,
            row,
        );
        self.trace(
            &base[i..],
            &variant[j..],
            x + i,
            y + j,
            split.remaining,
            row,
        );
    }
}

#[cfg(test)]
mod tests;

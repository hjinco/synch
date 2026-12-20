use super::MergeFailure;
use std::ops::Range;

const BOM: char = '\u{feff}';
const MAX_LINES: usize = 250_000;
const MAX_EDIT_DISTANCE: usize = 4_096;
const INVALID_X: u32 = u32::MAX;

// One diff at a time. Even a one-byte newline can take an entire slice
// descriptor, while the Myers frontier buffers and emitted hunks scale
// linearly with the edit-distance bound rather than N * M.
pub(super) fn scratch_bytes(input_bytes: u64) -> u64 {
    let lines = input_bytes.min(3 * MAX_LINES as u64);
    let max_edits = input_bytes.min(MAX_EDIT_DISTANCE as u64);
    let max_d = max_edits.div_ceil(2);
    let frontiers = if max_d == 0 {
        0
    } else {
        2 * (2 * max_d + 1) * size_of::<u32>() as u64
    };
    let replacements = 2 * max_edits * size_of::<Replacement<'_>>() as u64;
    lines * size_of::<&str>() as u64 + frontiers + replacements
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
    let mut output = String::with_capacity(
        local.len().max(remote.len()) + usize::from(bom) * BOM.len_utf8(),
    );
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

fn trim_common<'a, 'b>(
    base: &'a [&'a str],
    variant: &'b [&'b str],
) -> (usize, &'a [&'a str], &'b [&'b str]) {
    let prefix = base
        .iter()
        .zip(variant.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let base_rest = &base[prefix..];
    let variant_rest = &variant[prefix..];
    let suffix = base_rest
        .iter()
        .rev()
        .zip(variant_rest.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    (
        prefix,
        &base_rest[..base_rest.len() - suffix],
        &variant_rest[..variant_rest.len() - suffix],
    )
}

fn diff<'a>(base: &[&str], variant: &'a [&'a str]) -> Result<Vec<Replacement<'a>>, MergeFailure> {
    let (prefix, base_mid, variant_mid) = trim_common(base, variant);
    if base_mid.is_empty() && variant_mid.is_empty() {
        return Ok(Vec::new());
    }
    let mut collector = DiffCollector::new(variant);
    if base_mid.is_empty() || variant_mid.is_empty() {
        if base_mid.len() + variant_mid.len() > MAX_EDIT_DISTANCE {
            return Err(MergeFailure::Capacity);
        }
        collector.push(
            prefix..prefix + base_mid.len(),
            prefix..prefix + variant_mid.len(),
        );
        return Ok(collector.changes);
    }
    if base_mid.len().abs_diff(variant_mid.len()) > MAX_EDIT_DISTANCE {
        return Err(MergeFailure::Capacity);
    }
    let max_d = MAX_EDIT_DISTANCE
        .min(base_mid.len() + variant_mid.len())
        .div_ceil(2);
    let frontier_len = 2 * max_d + 1;
    let mut vf = vec![INVALID_X; frontier_len];
    let mut vr = vec![INVALID_X; frontier_len];
    myers_recurse(
        base_mid,
        variant_mid,
        prefix,
        prefix,
        MAX_EDIT_DISTANCE,
        &mut vf,
        &mut vr,
        &mut collector,
    )?;
    Ok(collector.changes)
}

struct MiddleSnake {
    x_start: usize,
    y_start: usize,
    x_end: usize,
    y_end: usize,
    d_left: usize,
    d_right: usize,
}

#[allow(clippy::too_many_arguments)]
fn myers_recurse<'a>(
    base: &[&str],
    variant: &[&str],
    base_offset: usize,
    variant_offset: usize,
    max_edit: usize,
    vf: &mut [u32],
    vr: &mut [u32],
    collector: &mut DiffCollector<'a>,
) -> Result<(), MergeFailure> {
    let prefix = base
        .iter()
        .zip(variant.iter())
        .take_while(|(a, b)| a == b)
        .count();
    let base = &base[prefix..];
    let variant = &variant[prefix..];
    let base_offset = base_offset + prefix;
    let variant_offset = variant_offset + prefix;
    if base.is_empty() && variant.is_empty() {
        return Ok(());
    }
    if base.is_empty() || variant.is_empty() {
        if base.len() + variant.len() > max_edit {
            return Err(MergeFailure::Capacity);
        }
        collector.push(
            base_offset..base_offset + base.len(),
            variant_offset..variant_offset + variant.len(),
        );
        return Ok(());
    }
    if base.len().abs_diff(variant.len()) > max_edit {
        return Err(MergeFailure::Capacity);
    }

    let snake = find_middle_snake(base, variant, max_edit, vf, vr)?;
    myers_recurse(
        &base[..snake.x_start],
        &variant[..snake.y_start],
        base_offset,
        variant_offset,
        snake.d_left,
        vf,
        vr,
        collector,
    )?;
    myers_recurse(
        &base[snake.x_end..],
        &variant[snake.y_end..],
        base_offset + snake.x_end,
        variant_offset + snake.y_end,
        snake.d_right,
        vf,
        vr,
        collector,
    )
}

fn find_middle_snake(
    base: &[&str],
    variant: &[&str],
    max_edit: usize,
    vf: &mut [u32],
    vr: &mut [u32],
) -> Result<MiddleSnake, MergeFailure> {
    let n = base.len();
    let m = variant.len();
    let delta = n as isize - m as isize;
    let odd = (delta & 1) != 0;
    let max_d = max_edit.min(n + m).div_ceil(2);
    let offset = max_d as isize;

    for d in 0..=max_d {
        let d_isize = d as isize;

        // Forward step: iterate k descending so equal-length alignments consume
        // the base line before the variant line.
        let mut k = d_isize;
        while k >= -d_isize {
            let x_opt = if d == 0 {
                Some(0u32)
            } else {
                let from_delete = (k > -d_isize)
                    .then(|| vf[(k - 1 + offset) as usize])
                    .filter(|&x| x != INVALID_X && (x as usize) < n)
                    .map(|x| x + 1);
                let from_insert = (k < d_isize)
                    .then(|| vf[(k + 1 + offset) as usize])
                    .filter(|&x| x != INVALID_X && (x as isize - (k + 1)) < m as isize);
                match (from_delete, from_insert) {
                    (Some(xd), Some(xi)) => Some(xd.max(xi)),
                    (Some(xd), None) => Some(xd),
                    (None, Some(xi)) => Some(xi),
                    (None, None) => None,
                }
            };
            let Some(x_start_u32) = x_opt else {
                vf[(k + offset) as usize] = INVALID_X;
                k -= 2;
                continue;
            };
            let x_start = x_start_u32 as usize;
            let mut x = x_start;
            let mut y = (x as isize - k) as usize;
            while x < n && y < m && base[x] == variant[y] {
                x += 1;
                y += 1;
            }
            vf[(k + offset) as usize] = x as u32;

            if odd && d > 0 {
                let r = k - delta;
                let prev_d = d_isize - 1;
                if r >= -prev_d && r <= prev_d {
                    let x_rev = vr[(r + offset) as usize];
                    if x_rev != INVALID_X && x >= x_rev as usize {
                        let y_start = (x_start as isize - k) as usize;
                        return Ok(MiddleSnake {
                            x_start,
                            y_start,
                            x_end: x,
                            y_end: y,
                            d_left: d,
                            d_right: d - 1,
                        });
                    }
                }
            }
            k -= 2;
        }

        if (!odd && 2 * d > max_edit) || (odd && d == max_d) {
            break;
        }

        // Reverse step: iterate r descending (larger forward diagonal k first)
        // to preserve base-first tie-breaking.
        let mut r = d_isize;
        while r >= -d_isize {
            let k = delta + r;
            let x_opt = if d == 0 {
                Some(n as u32)
            } else {
                let from_delete = (r < d_isize)
                    .then(|| vr[(r + 1 + offset) as usize])
                    .filter(|&x| x != INVALID_X && x > 0)
                    .map(|x| x - 1);
                let from_insert = (r > -d_isize)
                    .then(|| vr[(r - 1 + offset) as usize])
                    .filter(|&x| x != INVALID_X && (x as isize - (k - 1)) > 0);
                match (from_delete, from_insert) {
                    (Some(xd), Some(xi)) => Some(xd.min(xi)),
                    (Some(xd), None) => Some(xd),
                    (None, Some(xi)) => Some(xi),
                    (None, None) => None,
                }
            };
            let Some(x_end_u32) = x_opt else {
                vr[(r + offset) as usize] = INVALID_X;
                r -= 2;
                continue;
            };
            let x_end = x_end_u32 as usize;
            let mut x = x_end;
            let mut y = (x as isize - k) as usize;
            while x > 0 && y > 0 && base[x - 1] == variant[y - 1] {
                x -= 1;
                y -= 1;
            }
            vr[(r + offset) as usize] = x as u32;

            if !odd && k >= -d_isize && k <= d_isize {
                let x_fwd = vf[(k + offset) as usize];
                if x_fwd != INVALID_X && x_fwd as usize >= x {
                    let y_end = (x_end as isize - k) as usize;
                    return Ok(MiddleSnake {
                        x_start: x,
                        y_start: y,
                        x_end,
                        y_end,
                        d_left: d,
                        d_right: d,
                    });
                }
            }
            r -= 2;
        }
    }

    Err(MergeFailure::Capacity)
}

#[cfg(test)]
mod tests;

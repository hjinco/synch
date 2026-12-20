//! Compare host buffers in bounded windows, including on Wasm where copying
//! a whole journal payload into linear memory may exceed the heap.
use crate::{Expected, VaultContent, Writer};
use sync_platform::Bytes;

const WINDOW: usize = 8192;

fn valid_utf8(bytes: &impl Bytes) -> bool {
    let mut buffer = [0; WINDOW];
    let mut offset = 0;
    while offset < bytes.len() {
        let count = buffer.len().min(bytes.len() - offset);
        bytes.read(offset, &mut buffer[..count]);
        match std::str::from_utf8(&buffer[..count]) {
            Ok(_) => offset += count,
            // Read an incomplete code point again with the following window.
            Err(error) if error.error_len().is_none() && offset + count < bytes.len() => {
                offset += error.valid_up_to();
            }
            Err(_) => return false,
        }
    }
    true
}

/// Check that the host can compare the original and decode the replacement.
pub fn can_replace_text<H: VaultContent>(
    host: &H,
    path: &str,
    source: &H::Bytes,
    replacement: &H::Bytes,
) -> Result<bool, H::Error> {
    Ok(host.comparable(source, path)? && valid_utf8(replacement))
}

/// Check whether the bytes are consistent with truncation or an in-place
/// prefix overwrite. The caller still needs the journal to authorize recovery.
pub fn matches_partial_write(disk: &impl Bytes, source: &impl Bytes, target: &impl Bytes) -> bool {
    let prefix = matching_end(disk, target, 0);
    if prefix == disk.len() {
        return prefix < target.len();
    }
    prefix > 0 && disk.len() == source.len() && matching_end(disk, source, prefix) == disk.len()
}

pub(super) fn matches_expected<W: Writer>(
    expected: Expected<'_, W::Bytes, W::Text>,
    current: &W::Bytes,
) -> bool {
    match expected {
        Expected::Text(old) => W::decode(current).as_ref() == Some(old),
        Expected::Bytes(old) => {
            old.len() == current.len() && matching_end(old, current, 0) == old.len()
        }
    }
}

/// Find the first differing byte at or after `offset`, or the shorter length.
fn matching_end(a: &impl Bytes, b: &impl Bytes, mut offset: usize) -> usize {
    let end = a.len().min(b.len());
    let (mut left, mut right) = ([0; WINDOW], [0; WINDOW]);
    while offset < end {
        let count = (end - offset).min(left.len());
        a.read(offset, &mut left[..count]);
        b.read(offset, &mut right[..count]);
        if let Some(i) = left[..count].iter().zip(&right).position(|(x, y)| x != y) {
            return offset + i;
        }
        offset += count;
    }
    offset
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Buffer(Vec<u8>);
    impl Bytes for Buffer {
        fn len(&self) -> usize {
            self.0.len()
        }
        fn read(&self, offset: usize, out: &mut [u8]) {
            assert!(out.len() <= 8192);
            out.copy_from_slice(&self.0[offset..offset + out.len()]);
        }
        fn from_vec(bytes: Vec<u8>) -> Self {
            Self(bytes)
        }
        fn to_vec(&self) -> Vec<u8> {
            panic!("unexpected whole-file copy")
        }
    }

    #[test]
    fn distinguishes_truncation_and_overwritten_prefixes_from_independent_edits() {
        let check = |disk: &[u8]| {
            matches_partial_write(&disk.to_vec(), &b"abcd".to_vec(), &b"wxyz".to_vec())
        };
        assert!(check(b""));
        assert!(check(b"wx"));
        assert!(check(b"wxcd"));
        assert!(!check(b"wxed"));
        assert!(!check(b"wxyz"));
        assert!(!check(b"abcd"));
        assert!(!check(b"wxcd!"));
    }

    #[test]
    fn compares_the_whole_untouched_suffix_across_host_buffer_windows() {
        let len = 2 * WINDOW + 3;
        let source = Buffer(vec![1; len]);
        let target = Buffer(vec![2; len]);
        for prefix in [WINDOW - 1, WINDOW, WINDOW + 1] {
            let mut disk = Buffer(source.0.clone());
            disk.0[..prefix].fill(2);
            assert!(matches_partial_write(&disk, &source, &target));
            disk.0[len - 1] = 3;
            assert!(!matches_partial_write(&disk, &source, &target));
        }
    }

    #[test]
    fn utf8_validation_reads_host_bytes_in_bounded_windows() {
        for prefix in WINDOW - 3..=WINDOW {
            for end in ["é", "한", "🙂"] {
                let mut bytes = vec![b'a'; prefix];
                bytes.extend_from_slice(end.as_bytes());
                assert!(valid_utf8(&Buffer(bytes.clone())));
                bytes.pop();
                assert!(!valid_utf8(&Buffer(bytes.clone())));
                bytes.push(b'x');
                assert!(!valid_utf8(&Buffer(bytes)));
            }
        }
        assert!(valid_utf8(&Buffer(vec![b'a'; 8 * 1024 * 1024])));
    }
}

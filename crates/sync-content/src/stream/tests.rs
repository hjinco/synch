use super::*;

struct Reader<'a> {
    bytes: &'a [u8],
    length: u64,
    fragment: usize,
    windows: &'a mut Vec<usize>,
    stale: bool,
}
impl SequentialSource for Reader<'_> {
    type Error = &'static str;
    fn length(&self) -> u64 {
        self.length
    }
    fn read_next(&mut self, out: &mut [u8]) -> Result<usize, Self::Error> {
        self.windows.push(out.len());
        if self.fragment == 0 {
            return Ok(out.len() + 1);
        }
        let n = out.len().min(self.fragment).min(self.bytes.len());
        out[..n].copy_from_slice(&self.bytes[..n]);
        self.bytes = &self.bytes[n..];
        Ok(n)
    }
    fn check_identity(&self) -> Result<(), Self::Error> {
        if self.stale { Err("replaced") } else { Ok(()) }
    }
    fn changed() -> Self::Error {
        "length changed"
    }
    fn invalid(_: &str) -> Self::Error {
        "invalid"
    }
}

#[test]
fn sequential_only_hosts_can_fragment_reads_and_probe_eof_with_one_byte() {
    for (bytes, fragment, expected) in [
        (&b""[..], 2, vec![1]),
        (b"abcd", 2, vec![2, 2, 1]),
        (b"abc", 1, vec![2, 2, 2, 1]),
    ] {
        let mut windows = Vec::new();
        let mut received = Vec::new();
        let mut source = Reader {
            bytes,
            length: bytes.len() as u64,
            fragment,
            windows: &mut windows,
            stale: false,
        };
        let len = read_chunks(&mut source, &mut [0; 2], |chunk| {
            received.extend_from_slice(chunk);
            Ok(())
        });
        assert_eq!(len, Ok(bytes.len() as u64));
        assert_eq!(received, bytes);
        assert_eq!(windows, expected);
    }
}

#[test]
fn eof_alone_does_not_prove_a_complete_stable_read() {
    for (length, stale, expected) in [
        (0, false, "length changed"),
        (2, false, "length changed"),
        (4, false, "length changed"),
        (3, true, "replaced"),
    ] {
        let mut received = Vec::new();
        let mut source = Reader {
            bytes: b"abc",
            length,
            fragment: 2,
            windows: &mut vec![],
            stale,
        };
        let result = read_chunks(&mut source, &mut [0; 4], |chunk| {
            received.extend_from_slice(chunk);
            Ok(())
        });
        assert_eq!(result, Err(expected));
        assert!(received.len() as u64 <= length);
    }
}

#[test]
fn invalid_sizes_and_host_overruns_are_rejected_before_delivery() {
    for (length, window, reads) in [
        (1, 0, 0),
        (sync_platform::MAX_SAFE_INTEGER + 1, 1, 0),
        (1, 1, 1),
    ] {
        let mut windows = vec![];
        let mut source = Reader {
            bytes: b"a",
            length,
            fragment: 0,
            windows: &mut windows,
            stale: false,
        };
        let result = read_chunks(&mut source, &mut [0; 1][..window], |_| {
            panic!("invalid chunk")
        });
        assert_eq!(result, Err("invalid"));
        assert_eq!(windows.len(), reads);
    }
}

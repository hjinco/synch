use sync_content::{
    stream::SequentialSource,
    v3::{
        FileDigest, MAX_BLOCK, MAX_FILE,
        partition::{Partitioner, scan, single_block},
    },
};

const LENGTHS: [usize; 7] = [4764293, 4645005, 4296566, 3580122, 4960898, 2830046, 88931];

struct Input<'a> {
    bytes: &'a [u8],
    length: u64,
    fragment: usize,
    probe_error: bool,
    changed: bool,
}

impl<'a> Input<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            length: bytes.len() as u64,
            fragment: 17011,
            probe_error: false,
            changed: false,
        }
    }
}

impl SequentialSource for Input<'_> {
    type Error = &'static str;
    fn length(&self) -> u64 {
        self.length
    }
    fn check_identity(&self) -> Result<(), Self::Error> {
        if self.changed {
            return Err("replaced");
        }
        Ok(())
    }
    fn read_next(&mut self, buffer: &mut [u8]) -> Result<usize, Self::Error> {
        if self.probe_error && self.bytes.is_empty() {
            return Err("probe");
        }
        let n = buffer.len().min(self.fragment).min(self.bytes.len());
        buffer[..n].copy_from_slice(&self.bytes[..n]);
        self.bytes = &self.bytes[n..];
        Ok(n)
    }
    fn changed() -> Self::Error {
        "changed"
    }
    fn invalid(_: &str) -> Self::Error {
        "invalid"
    }
}

fn verify(bytes: &[u8], expected: &[usize]) {
    let mut offset = 0;
    let mut lengths = vec![];
    let file = scan(&mut Input::new(bytes), |cut| {
        assert_eq!(cut.offset, offset as u64);
        let end = offset + cut.bytes.len();
        assert_eq!(cut.bytes, &bytes[offset..end]);
        assert_eq!(cut.digest, FileDigest::of(cut.bytes));
        lengths.push(cut.bytes.len());
        offset = end;
        Ok(())
    })
    .unwrap();
    assert_eq!(lengths, expected);
    assert_eq!(file.cuts, expected.len() as u32);
    assert_eq!(file.file, FileDigest::of(bytes));
    assert_eq!(offset, bytes.len());
}

#[test]
fn v1_reference_fragmentation_restart_and_prefix_insertion() {
    let mut state: u32 = 0x13579bdf;
    let mut bytes: Vec<_> = (0..24 * 1024 * 1024 + 37)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            (state >> 24) as u8
        })
        .collect();
    verify(&bytes, &LENGTHS);
    let mut direct = bytes[..LENGTHS[0]].to_vec();
    assert_eq!(single_block(&direct), Ok(FileDigest::of(&direct)));
    direct.push(bytes[LENGTHS[0]]);
    assert_eq!(single_block(&direct), Err("Manifest required"));

    let mut worker = Partitioner::default();
    let mut remaining = bytes.as_slice();
    let mut lengths = vec![];
    while !remaining.is_empty() {
        if let Some(cut) = worker.push(&mut remaining).unwrap() {
            lengths.push(cut.bytes.len());
            if lengths.len() == 2 {
                let checkpoint = worker.checkpoint();
                assert_eq!(checkpoint.cuts(), 2);
                remaining = &bytes[checkpoint.offset() as usize..];
                worker = Partitioner::resume(checkpoint);
            }
        }
    }
    let summary = worker
        .finish(
            |cut| {
                lengths.push(cut.bytes.len());
                Ok(())
            },
            |e| e,
        )
        .unwrap();
    assert_eq!(lengths, LENGTHS);
    assert_eq!(summary.file, FileDigest::of(&bytes));

    bytes.insert(0, 0x42);
    let mut shifted = LENGTHS;
    shifted[0] += 1;
    verify(&bytes, &shifted);
}

#[test]
fn empty_short_full_and_overflow_windows() {
    verify(&[], &[]);
    verify(b"x", &[1]);
    let bytes = vec![0; MAX_BLOCK + 1];
    verify(&bytes[..MAX_BLOCK], &[MAX_BLOCK]);
    verify(&bytes, &[MAX_BLOCK, 1]);
    assert_eq!(single_block(&bytes), Err("Manifest required"));
    let full = bytes[..MAX_BLOCK].to_vec();
    assert_eq!(single_block(&full), Ok(FileDigest::of(&full)));
}

#[test]
fn no_final_cut_on_failed_probe_short_input_or_identity_change() {
    let bytes = vec![0; MAX_BLOCK];
    for data in [&[][..], &bytes[..1], &bytes[..]] {
        for (input, error) in [
            (
                Input {
                    probe_error: true,
                    ..Input::new(data)
                },
                "probe",
            ),
            (
                Input {
                    changed: true,
                    ..Input::new(data)
                },
                "replaced",
            ),
            (
                Input {
                    length: data.len() as u64 + 1,
                    ..Input::new(data)
                },
                "changed",
            ),
            (
                Input {
                    length: MAX_FILE + 1,
                    ..Input::new(data)
                },
                "invalid",
            ),
        ] {
            let mut input = input;
            assert_eq!(scan(&mut input, |_| panic!("speculative cut")), Err(error));
        }
    }
    assert_eq!(
        scan(
            &mut Input {
                length: 1,
                ..Input::new(b"ab")
            },
            |_| panic!()
        ),
        Err("changed")
    );
    assert_eq!(
        scan(&mut Input::new(b"abc"), |_| Err("cancelled")),
        Err("cancelled")
    );
}

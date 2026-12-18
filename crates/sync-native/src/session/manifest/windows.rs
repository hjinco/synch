use super::*;
use sync_content::v3::{KeyVersion, MAX_BLOCK, MIN_BLOCK, Members};

struct Input<'a> {
    bytes: &'a [u8],
    declared: u64,
    fragment: usize,
    replaced: bool,
}

impl SequentialSource for Input<'_> {
    type Error = Error;

    fn length(&self) -> u64 {
        self.declared
    }

    fn read_next(&mut self, buffer: &mut [u8]) -> Result<usize> {
        assert!(!buffer.is_empty());
        assert!(buffer.len() <= plan::read_window(self.declared));
        let n = buffer.len().min(self.fragment).min(self.bytes.len());
        buffer[..n].copy_from_slice(&self.bytes[..n]);
        self.bytes = &self.bytes[n..];
        Ok(n)
    }

    fn check_identity(&self) -> Result<()> {
        assert!(self.bytes.is_empty());
        if self.replaced {
            Err(Self::changed())
        } else {
            Ok(())
        }
    }

    fn changed() -> Error {
        Error::StaleLocal
    }
    fn invalid(message: &str) -> Error {
        Error::Local(message.into())
    }
}

fn plan(bytes: &[u8], declared: usize, fragment: usize, replaced: bool) -> Result<plan::Root> {
    let mut source = Input {
        bytes,
        declared: declared as u64,
        fragment,
        replaced,
    };
    let scope = Scope {
        vault: "00000000-0000-4000-8000-000000000001".parse()?,
        entry: "00000000-0000-4000-8000-000000000002".parse()?,
        key_version: KeyVersion::MIN,
    };
    scan(
        &mut source,
        &Scratch::default(),
        &|| Ok(()),
        scope,
        None,
        plan::MemoryIndex::default(),
    )
}

#[test]
fn short_reads_and_exact_windows_require_verified_eof() {
    let bytes = vec![0; MAX_BLOCK];
    for length in [
        0,
        1,
        MIN_BLOCK - 1,
        MIN_BLOCK,
        MIN_BLOCK + 1,
        MAX_BLOCK - 1,
        MAX_BLOCK,
    ] {
        let input = &bytes[..length];
        let root = plan(input, length, 17011, false).unwrap();
        assert_eq!(root.file(), FileDigest::of(input));
        assert!(matches!(root, plan::Root::Block(_)));
    }
    for length in [0, MIN_BLOCK] {
        let input = &bytes[..length + 1];
        for fragment in [length.max(1), usize::MAX] {
            assert!(matches!(
                plan(input, length, fragment, false),
                Err(Error::StaleLocal)
            ));
        }
        assert!(matches!(
            plan(&bytes[..length], length, 17011, true),
            Err(Error::StaleLocal)
        ));
    }
    assert!(matches!(plan(b"ab", 3, 1, false), Err(Error::StaleLocal)));
}

#[test]
fn the_probe_byte_reaches_the_partition_v1_reference_cut() {
    // The first cut of the shared partition v1 test vector.
    const CUT: usize = 4_764_293;
    let mut x = 0x13579bdfu32;
    let bytes: Vec<_> = (0..=CUT)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            (x >> 24) as u8
        })
        .collect();
    for fragment in [17011, MIN_BLOCK + 1] {
        let direct = plan(&bytes[..CUT], CUT, fragment, false).unwrap();
        assert!(matches!(direct, plan::Root::Block(_)));
        let plan::Root::Manifest { manifest, .. } =
            plan(&bytes, bytes.len(), fragment, false).unwrap()
        else {
            panic!()
        };
        assert_eq!(manifest.file(), FileDigest::of(&bytes));
        let Members::Blocks(blocks) = manifest.members() else {
            panic!()
        };
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].file(), direct.file());
        assert_eq!(blocks[1].file(), FileDigest::of(&bytes[CUT..]));
    }
}

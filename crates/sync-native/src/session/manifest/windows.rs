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
    measured_plan(
        bytes,
        declared,
        fragment,
        replaced,
        Default::default(),
        &|| Ok(()),
    )
}

fn measured_plan(
    bytes: &[u8],
    declared: usize,
    fragment: usize,
    replaced: bool,
    settings: read_ahead::PlanningReads,
    check: &dyn Fn() -> Result<()>,
) -> Result<plan::Root> {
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
    let mut reader = read_ahead::Reader::new(&mut source, settings);
    let root = scan(
        &mut reader,
        &Scratch::default(),
        check,
        scope,
        None,
        plan::MemoryIndex::default(),
    )?;
    reader.pass.accepted = true;
    Ok(root)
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
        let plan::Root::Manifest { manifest, .. } = measured_plan(
            &bytes,
            bytes.len(),
            fragment,
            false,
            tuned().planning_reads(),
            &|| Ok(()),
        )
        .unwrap() else {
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

#[test]
fn adaptive_reads_count_discarded_plans_and_still_probe_growth() {
    let budget = tuned();
    budget.enable_metrics();
    let stats = || budget.metrics().unwrap().planning.unwrap();
    let bytes = vec![1; MIN_BLOCK + 1];
    let run = |declared, replaced, check: &dyn Fn() -> Result<()>| {
        measured_plan(
            &bytes,
            declared,
            usize::MAX,
            replaced,
            budget.planning_reads(),
            check,
        )
    };
    let valid = run(bytes.len(), false, &|| Ok(())).unwrap();
    assert_eq!(valid.file(), FileDigest::of(&bytes));
    assert_eq!(stats().discarded_bytes, 0);
    assert!(matches!(
        run(bytes.len(), true, &|| Ok(())),
        Err(Error::StaleLocal)
    ));
    assert!(matches!(
        run(MIN_BLOCK, false, &|| Ok(())),
        Err(Error::StaleLocal)
    ));
    assert!(run(bytes.len(), false, &|| Err(Error::closed())).is_err());
    let total = stats();
    assert_eq!(total.discarded_bytes, 2 * bytes.len() as u64 + (128 << 10));
    assert_eq!(total.bytes, total.discarded_bytes + bytes.len() as u64);
    assert!(total.peak_read_bytes <= plan::read_window(bytes.len() as u64) as u64);
}

#[tokio::test]
async fn a_same_length_edit_before_open_discards_the_plan() {
    let dir = tempfile::tempdir().unwrap();
    let vault = Vault::new(dir.path(), dir.path()).unwrap();
    let expected = FileDigest::of(b"abcd");
    std::fs::write(dir.path().join("note.md"), b"abce").unwrap();
    let budget = tuned();
    budget.enable_metrics();
    let mut source = snapshot(open(vault, "note.md".into(), expected).unwrap(), expected);
    source.reads = budget.planning_reads();
    let root = source.plan(prior::scope(), None).await.unwrap();
    assert_ne!(root.file(), expected);
    let stats = budget.metrics().unwrap().planning.unwrap();
    assert_eq!((stats.bytes, stats.discarded_bytes), (4, 4));
}

fn tuned() -> ByteBudget<Vec<u8>, Error> {
    use sync_resources::memory::{LocalTuning, ResourceProfile};
    let budget = ByteBudget::adaptive(
        ResourceProfile::Cli,
        None,
        Default::default(),
        Default::default(),
        invalid,
    )
    .unwrap();
    budget
        .set_local_tuning(LocalTuning {
            read_ahead: true,
            ..Default::default()
        })
        .unwrap();
    budget
}

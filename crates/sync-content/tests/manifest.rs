use futures_util::FutureExt;
use std::collections::BTreeMap;
use sync_content::ContentRef;
use sync_content::v3::partition::Summary;
use sync_content::v3::plan::{Builder, Index, MemoryIndex, Origin, Previous, Root, Scan, Scope};
use sync_content::v3::*;

#[path = "support/pages.rs"]
mod pages;
use pages::{Journal, block, file, id, scope};

fn root(n: usize, members: Members) -> Result<Manifest, &'static str> {
    Manifest::new(scope().key_version, file(n), n as u32, members)
}

#[test]
fn inline_bounds_order_multiplicity_and_membership() {
    let a = block(1);
    let b = block(2);
    for n in [0, 1, 257, MAX_BLOCKS + 1] {
        assert!(root(n, Members::Blocks(vec![a; n.min(257)])).is_err());
    }
    let m = root(3, Members::Blocks(vec![a, b, a])).unwrap();
    assert_eq!(Manifest::decode(&m.encode()), Ok(m.clone()));
    assert!(m.check_members(&[b.id, a.id]).is_ok());
    for bad in [
        vec![a.id],
        vec![a.id, b.id, a.id],
        vec![b.id, b.id],
        vec![a.id, id(3)],
    ] {
        assert!(m.check_members(&bad).is_err());
    }
    for bad in [
        Block { id: a.id, ..b },
        Block { length: 0, ..a },
        Block {
            length: MAX_BLOCK as u32 + 1,
            ..a
        },
        Block { length: 1, ..a },
    ] {
        assert!(root(2, Members::Blocks(vec![bad, a])).is_err());
    }
    let mut trailing = m.encode();
    trailing.push(0);
    let mut unknown_version = m.encode();
    unknown_version[1] = 2;
    let mut unknown_partition = m.encode();
    unknown_partition[2] = 0;
    for invalid in [
        trailing,
        unknown_version,
        unknown_partition,
        vec![0; MAX_INDEX_CIPHER],
    ] {
        assert!(Manifest::decode(&invalid).is_err());
    }
}

#[test]
fn rejects_noncanonical_cbor_and_invalid_record_bounds() {
    let page = Page::new(vec![block(4); PAGE_SIZE]).unwrap();
    let bytes = page.encode();
    assert_eq!(bytes.len(), 53253);
    assert_eq!(Page::decode(&bytes).unwrap(), page);
    assert!(Page::new(vec![]).is_err());
    assert!(Page::new(vec![block(4); PAGE_SIZE + 1]).is_err());
    let mut not_minimal = bytes.clone();
    not_minimal.insert(1, 0x18);
    assert!(Page::decode(&not_minimal).is_err());
    let mut trailing = bytes.clone();
    trailing.push(0);
    assert!(Page::decode(&trailing).is_err());
    let mut invalid_uuid = bytes.clone();
    invalid_uuid[5 + 6] = 0x90;
    assert!(Page::decode(&invalid_uuid).is_err());
    for n in [0, 1, 2, 3, 4, 5, 52, bytes.len() - 1] {
        assert!(Page::decode(&bytes[..n]).is_err());
    }
}

#[test]
fn index_checks_coverage_position_and_each_parent_independently() {
    let a = Page::new(vec![block(1); PAGE_SIZE]).unwrap();
    let b = Page::new(vec![block(2)]).unwrap();
    let first = a.descriptor(id(3), 0, 0);
    let last = b.descriptor(id(4), PAGE_SIZE as u64, a.length());
    let build = |p, q| root(PAGE_SIZE + 1, Members::Pages(vec![p, q]));
    let manifest = build(first, last).unwrap();
    assert_eq!(Manifest::decode(&manifest.encode()).unwrap(), manifest);
    manifest.check_page(0, &a).unwrap();
    manifest.check_page(1, &b).unwrap();
    assert!(manifest.check_page(1, &a).is_err());
    assert!(manifest.check_page(2, &b).is_err());
    assert!(a.check_members(&[id(2)]).is_err());
    assert!(b.check_members(&[id(1)]).is_err());
    assert!(manifest.check_members(&[id(3), id(4)]).is_ok());
    assert!(build(last, first).is_err());
    for invalid in [
        PageDescriptor {
            id: first.id,
            ..last
        },
        PageDescriptor {
            first_ordinal: 0,
            ..last
        },
        PageDescriptor {
            first_offset: u64::MAX,
            ..last
        },
        PageDescriptor { count: 2, ..last },
        PageDescriptor {
            first_offset: last.first_offset - 1,
            ..last
        },
    ] {
        assert!(build(first, invalid).is_err());
    }
    // Offset is plausible given the descriptor, but disagrees with the authenticated page.
    let bad = build(
        first,
        PageDescriptor {
            first_offset: last.first_offset + 1,
            ..last
        },
    )
    .unwrap();
    assert!(bad.check_page(0, &a).is_err());
    assert!(bad.check_page(1, &b).is_err());

    let pages = (0..MAX_PAGES)
        .map(|i| PageDescriptor {
            id: id(10 + i as u32),
            first_ordinal: (i * PAGE_SIZE) as u64,
            first_offset: i as u64 * a.length(),
            ..first
        })
        .collect();
    let max = root(MAX_BLOCKS, Members::Pages(pages)).unwrap();
    assert!(max.encode().len() + OVERHEAD <= MAX_INDEX_CIPHER);
    assert_eq!(Manifest::decode(&max.encode()).unwrap(), max);
}

fn build(
    journal: Journal,
    previous: Option<(Scope, Previous<'_>)>,
    values: &[u32],
) -> (Root, Journal) {
    pages::build(journal, previous, values)
        .now_or_never()
        .unwrap()
}

#[test]
fn direct_manifest_direct_and_duplicate_block_occurrences() {
    let (empty, _) = build(Journal::default(), None, &[]);
    assert_eq!(empty.file(), FileDigest::of(&[]));
    assert!(matches!(empty.reference(), ContentRef::Block(_)));
    let (Root::Block(first), journal) = build(Journal::default(), None, &[1]) else {
        panic!()
    };
    let (
        Root::Manifest {
            id,
            manifest,
            origins,
        },
        journal,
    ) = build(
        journal,
        Some((scope(), Previous::Block(first.block))),
        &[1, 1, 2],
    )
    else {
        panic!()
    };
    assert_eq!(origins, [Origin::Verified, Origin::Verified, Origin::Fresh]);
    let Members::Blocks(records) = manifest.members() else {
        panic!()
    };
    assert_eq!(records[0], records[1]);
    assert_eq!(records[0], first.block);
    let (Root::Block(last), _) = build(
        journal,
        Some((scope(), Previous::Manifest(id, &manifest))),
        &[2],
    ) else {
        panic!()
    };
    assert_eq!(last.block, records[2]);
    assert_eq!(last.origin, Origin::Verified);

    for n in [256, 257] {
        let (Root::Manifest { manifest, .. }, journal) =
            build(Journal::default(), None, &vec![1; n])
        else {
            panic!()
        };
        assert_eq!(journal.staged.len(), usize::from(n == 257));
        assert_eq!(manifest.count(), n as u32);
        assert_eq!(journal.next, if n == 256 { 2 } else { 3 });
    }
}

#[test]
fn reuse_requires_the_same_vault_entry_and_content_key() {
    for foreign in [
        Scope {
            vault: id(10),
            ..scope()
        },
        Scope {
            entry: id(11),
            ..scope()
        },
        Scope {
            key_version: KeyVersion::new(4).unwrap(),
            ..scope()
        },
    ] {
        let (Root::Block(result), _) = build(
            Journal::default(),
            Some((foreign, Previous::Block(block(99)))),
            &[99],
        ) else {
            panic!()
        };
        assert_eq!(result.origin, Origin::Fresh);
        assert_ne!(result.block.id, id(99));
    }
}

#[test]
fn only_changed_pages_are_rewritten_and_identical_groups_get_distinct_ids() {
    pages::exercise().now_or_never().unwrap();
}

#[test]
fn rejects_inconsistent_repeated_ids_across_pages_and_incomplete_plans() {
    async {
        let a = Page::new(vec![block(11); PAGE_SIZE]).unwrap();
        let b = Page::new(vec![Block {
            id: id(11),
            ..block(12)
        }])
        .unwrap();
        let m = root(
            1025,
            Members::Pages(vec![
                a.descriptor(id(5), 0, 0),
                b.descriptor(id(6), 1024, a.length()),
            ]),
        )
        .unwrap();
        let journal = Journal {
            pages: BTreeMap::from([(id(5), a), (id(6), b)]),
            ..Default::default()
        };
        assert!(
            Builder::new(
                scope(),
                MemoryIndex::default(),
                journal,
                Some((scope(), Previous::Manifest(id(7), &m)))
            )
            .await
            .is_err()
        );
        let mut plan = Builder::new(scope(), MemoryIndex::default(), Journal::default(), None)
            .await
            .unwrap();
        plan.push(FileDigest::of(b"short")).await.unwrap();
        assert!(plan.push(block(1).file()).await.is_err());
        assert!(
            plan.finish(Summary {
                file: file(1),
                cuts: 1
            })
            .await
            .is_err()
        );
    }
    .now_or_never()
    .unwrap();
}

#[test]
fn private_snapshots_reuse_the_file_digest_and_keep_the_same_block_plan() {
    use sync_platform::Bytes;

    struct Snapshot(Vec<u8>, FileDigest);
    impl Bytes for Snapshot {
        fn len(&self) -> usize {
            self.0.len()
        }
        fn read(&self, offset: usize, out: &mut [u8]) {
            assert!(
                self.len() > MIN_BLOCK,
                "direct plans must not reread the snapshot"
            );
            out.copy_from_slice(&self.0[offset..offset + out.len()]);
        }
        fn from_vec(bytes: Vec<u8>) -> Self {
            let file = FileDigest::of(&bytes);
            Self(bytes, file)
        }
        fn to_vec(&self) -> Vec<u8> {
            panic!("no snapshot copy")
        }
        fn snapshot_sha256(&self) -> Option<Digest> {
            Some(self.1.sha256)
        }
    }

    async {
        let start = |n| Scan::new(scope(), MemoryIndex::default(), Journal::default(), None, n);
        for n in [0, 4, MIN_BLOCK, MIN_BLOCK + 1, MAX_BLOCK + 1] {
            let bytes = Snapshot::from_vec(vec![7; n]);
            let mut reference = start(n as u64).await.unwrap();
            reference.push(&bytes.0).await.unwrap();
            let (expected, _) = reference.finish().await.unwrap();
            let (actual, _) = start(n as u64)
                .await
                .unwrap()
                .snapshot(&bytes, async || Ok(()))
                .await
                .unwrap();
            assert_eq!(actual.file(), bytes.1);
            match (expected, actual) {
                (Root::Block(a), Root::Block(b)) => assert_eq!(a, b),
                (Root::Manifest { manifest: a, .. }, Root::Manifest { manifest: b, .. }) => {
                    assert_eq!(a, b)
                }
                _ => panic!("snapshot changed block layout"),
            }
        }
        let bytes = Snapshot::from_vec(vec![1; 4]);
        let mut partial = start(5).await.unwrap();
        partial.push(b"a").await.unwrap();
        assert!(partial.snapshot(&bytes, async || Ok(())).await.is_err());
        assert!(
            start(3)
                .await
                .unwrap()
                .snapshot(&bytes, async || Ok(()))
                .await
                .is_err()
        );
    }
    .now_or_never()
    .unwrap();
}

#[test]
fn interrupted_scans_never_finalize_and_the_memory_index_is_bounded() {
    async {
        let start = |n| Scan::new(scope(), MemoryIndex::default(), Journal::default(), None, n);
        assert!(start(MAX_FILE + 1).await.is_err());
        let mut short = start(2).await.unwrap();
        short.push(b"a").await.unwrap();
        assert!(short.finish().await.is_err());
        let mut grew = start(1).await.unwrap();
        grew.push(b"a").await.unwrap();
        assert!(grew.push(b"b").await.is_err());
        assert!(grew.finish().await.is_err());
        let (root, _) = start(0).await.unwrap().finish().await.unwrap();
        assert_eq!(root.file(), FileDigest::of(&[]));
        let mut index = MemoryIndex::default();
        for n in 1..=8192 {
            index.reserve(id(n), None).await.unwrap();
        }
        assert!(index.reserve(id(8193), None).await.is_err());
        assert!(start(1).await.is_ok());
        assert!(
            Builder::new(scope(), index, Journal::default(), None)
                .await
                .is_err()
        );
    }
    .now_or_never()
    .unwrap();
}

#[test]
fn a_block_cannot_use_its_own_or_a_sibling_page_id() {
    for child in [10, 11] {
        let first = Page::new(vec![block(child); PAGE_SIZE]).unwrap();
        let last = Page::new(vec![block(12)]).unwrap();
        let manifest = root(
            PAGE_SIZE + 1,
            Members::Pages(vec![
                first.descriptor(id(10), 0, 0),
                last.descriptor(id(11), PAGE_SIZE as u64, first.length()),
            ]),
        )
        .unwrap();
        assert!(manifest.check_page(0, &first).is_err());
        manifest.check_page(1, &last).unwrap();
    }
}

use super::*;
use manifest::{Reader, Sink, Stage, Writes};
use sync_content::v3::MAX_BLOCK;

#[test]
fn buffered_publication_requires_the_specific_operation_and_a_verifiable_base() {
    let limit = MAX_BLOCK as u64;
    let snapshot = Some(Reader::Snapshot {
        limit: u32::MAX as u64,
    });
    for root in [
        Some(ContentRef::Block(id(1))),
        Some(ContentRef::Manifest(id(2))),
        Some(ContentRef::WholeV2(id(3))),
    ] {
        let create = Writes {
            create: true,
            manifest: Some(Sink::Buffered),
            ..Writes::default()
        };
        let replace = Writes {
            create: false,
            replace_text: true,
            ..create
        };
        assert!(!Writes::default().installs(PATH, root, 0, None, snapshot));
        assert!(!create.installs(PATH, root, limit, None, None));
        assert!(create.installs(PATH, root, limit, None, snapshot));
        assert_eq!(
            create.installs(PATH, root, limit + 1, None, snapshot),
            !matches!(root, Some(ContentRef::Block(_)))
        );
        assert!(!create.installs(PATH, root, u32::MAX as u64 + 1, None, snapshot));
        assert!(!create.installs(PATH, root, 1, Some(0), snapshot));
        assert!(!replace.installs(PATH, root, 1, None, snapshot));
        assert!(!replace.installs(PATH, root, 1, Some(0), None));
        assert!(replace.installs(PATH, root, 1, Some(limit + 1), snapshot));
        assert!(!replace.installs(
            PATH,
            root,
            1,
            Some(limit + 1),
            Some(Reader::Snapshot { limit })
        ));
        for path in ["file.bin", "note.txt", "board.canvas", "Folder/.md"] {
            assert!(
                !replace.installs(path, root, 1, Some(0), snapshot),
                "{path}"
            );
        }
        assert!(replace.installs(PATH, root, limit, Some(limit), snapshot));
        let binary = Writes {
            replace_binary: true,
            ..create
        };
        assert!(binary.installs("image.png", root, limit, Some(limit + 1), snapshot));
        assert!(!binary.installs(PATH, root, limit, Some(limit), snapshot));
        assert!(!binary.installs(
            "image.png",
            root,
            1,
            Some(limit + 1),
            Some(Reader::Snapshot { limit })
        ));
    }
}

#[test]
fn a_private_stage_grants_neither_local_ranges_nor_unconditional_publication() {
    let root = Some(ContentRef::Manifest(id(1)));
    let size = MAX_BLOCK as u64 + 1;
    let snapshot = Reader::Snapshot { limit: size };
    assert_eq!(snapshot.reservation(size, true), Some(SLOT + 2 * size));
    assert!(snapshot.verifies(size));
    assert!(!snapshot.verifies(size + 1));
    for (create, replace) in [(true, false), (false, true), (false, false)] {
        let writes = Writes {
            manifest: Some(Sink::Private { create, replace }),
            ..Writes::default()
        };
        assert_eq!(writes.installs(PATH, root, size, None, None), create);
        assert_eq!(
            writes.installs(PATH, root, size, Some(size), Some(snapshot)),
            replace
        );
        assert!(!writes.installs(PATH, Some(ContentRef::Block(id(2))), 1, None, None));
        for reader in [Reader::Sequential, Reader::Ranges] {
            assert_eq!(reader.reservation(size, true), Some(SLOT));
            assert_eq!(
                writes.installs(
                    "shrunk.md",
                    Some(ContentRef::Block(id(2))),
                    1,
                    Some(size),
                    Some(reader)
                ),
                replace
            );
            assert_eq!(
                writes.installs("file.bin", root, size, Some(size), Some(reader)),
                replace
            );
        }
    }
}

#[test]
fn revoking_writes_during_a_live_check_prevents_publication_or_a_move() {
    let client = Client::new(&Rc::default());
    client.write(b"old");
    client.writer().compare_bytes.set(true);
    let hash = digest(&FileDigest::of(b"old").sha256);
    let grant = block_on(client.budget().request_bulk(SLOT)).unwrap();
    let stage = manifest::BufferedDownload::new::<Client>(&grant, FileDigest::of(b"new")).unwrap();
    let stage = block_on(Stage::<Client>::append(stage, b"new".to_vec())).unwrap();
    let writes = client.0.writes.get();
    client.0.revoke_on_read.set(true);
    assert!(
        !block_on(stage.publish(&client, PATH, Some(&hash), id(3), async {
            panic!("unexpected journal")
        }))
        .unwrap()
    );
    for to in [Some("other.md"), None] {
        client.0.writes.set(writes);
        client.0.revoke_on_read.set(true);
        let revision = Revision {
            entry_id: id(2),
            revision: 2,
            op: if to.is_some() {
                Operation::Upsert
            } else {
                Operation::Delete
            },
            content_ref: to.map(|_| ContentRef::Block(id(4))),
        };
        assert!(!block_on(client.move_checked(PATH, to, &hash, revision)).unwrap());
    }
    assert_eq!(client.received(), b"old");
    assert!(!client.writer().files.borrow().contains_key("other.md"));
}

#[test]
fn a_reader_lost_while_waiting_for_memory_cannot_start_an_upload() {
    use futures_util::FutureExt;
    let client = Client::new(&Rc::default());
    let peer = block_on(client.budget().request_bulk(SLOT)).unwrap();
    client.write(b"note");
    let blocks = client.blocks();
    let mut work = Box::pin(blocks.push(id(2), PATH, 0, FileDigest::of(b"note")));
    assert!(work.as_mut().now_or_never().is_none());
    client.0.reader_unavailable.set(true);
    drop(peer);
    assert!(block_on(work).is_err());
    assert_eq!(client.0.snapshot_reads.get(), 0);
    assert_eq!(client.budget().usage().reserved, 0.);
    assert!(client.0.tables.get(&id(2).to_string()).is_none());
}

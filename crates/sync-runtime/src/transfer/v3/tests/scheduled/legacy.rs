use super::*;
use crate::execution::mutation::Writer as _;

#[test]
fn whole_roots_authenticate_before_install_and_replay_without_downloading() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let entry = id(2).to_string();
    let root = id(5).to_string();
    let plain = b"original content".to_vec();
    let sealed = block_on(reader.cipher().encrypt_blob(&plain, &root)).unwrap();
    let hash = digest(&FileDigest::of(&plain).sha256);
    let envelope = block_on(reader.cipher().encrypt_metadata(
        &sync_content::Metadata {
            path: PATH.into(),
            hash: Some(hash.clone()),
        },
        &sync_content::Context {
            entry_id: &entry,
            op: Operation::Upsert,
            revision: 1,
            blob_id: Some(&root),
        },
    ))
    .unwrap();
    let page = json!({"targetCursor":33,"hasMore":false,"entries":[{
        "entryId":entry,"updatedSeq":33,"updatedAt":8,"deleted":false,"revision":1,"encryptedMetadata":envelope,
        "contentRef":{"rootId":root,"rootKind":"whole"},"rootCipherBytes":sealed.len()
    }]});
    for body in [sealed[..sealed.len() - 1].to_vec(), {
        let mut damaged = sealed.clone();
        *damaged.last_mut().unwrap() ^= 1;
        damaged
    }] {
        server.body.replace(body);
        server.pages.borrow_mut().push_back(page.clone());
        assert!(block_on(reader.queue().pull(None)).is_err());
        assert!(reader.writer().files.borrow().is_empty());
        assert!(reader.0.tables.get(&entry).is_none());
        assert_eq!(reader.0.cursor.get(), 0);
        assert_eq!(reader.budget().usage().reserved, 0.);
    }
    server.body.replace(sealed);
    for _ in 0..2 {
        reader.0.cursor.set(0);
        server.pages.borrow_mut().push_back(page.clone());
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.0.cursor.get(), 33);
        assert_eq!(reader.received(), plain);
        assert_eq!(reader.state().base.hash.as_ref(), Some(&hash));
        assert_eq!(server.gets.get(), 3);
    }
}

#[test]
fn retained_whole_is_verified_before_consumers_and_never_installed() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let entry = id(2);
    let root = id(5);
    let plain = vec![21; 80_000];
    let sealed = block_on(reader.cipher().encrypt_blob(&plain, &root.to_string())).unwrap();
    let file = FileDigest::of(&plain);
    let revision = Revision {
        entry_id: entry,
        revision: 7,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::WholeV2(root)),
    };
    let history = |rev: u64, hash| {
        let encrypted = block_on(Local(&reader).seal_draft(
            revision,
            &Metadata {
                path: PATH.to_owned(),
                content_key_version: Some(KeyVersion::MIN),
                length: Some(file.length),
                sha256: hash,
            },
        ))
        .unwrap();
        serde_json::from_value::<crate::history::Version>(json!({
            "versionId":"retained", "reason":"before_v3",
            "sourceRevision":rev, "op":"upsert", "encryptedMetadata":encrypted,
            "contentRef":{"rootId":root,"rootKind":"whole"}, "rootCipherBytes":sealed.len(), "capturedAt":10
        })).unwrap().retained(entry).unwrap()
    };
    let read = |version, output: &mut Vec<u8>| {
        let blocks = reader.blocks();
        block_on(blocks.guarded(blocks.preview(version, |path, bytes| {
            assert_eq!(path, PATH);
            output.extend_from_slice(&bytes);
            Ok(FileDigest::of(&bytes))
        })))
    };
    let mut output = Vec::new();
    server.body.replace(sealed.clone());
    assert!(read(history(8, None), &mut output).is_err());
    assert_eq!(server.gets.get(), 0);
    assert!(read(history(7, Some([0; 32])), &mut output).is_err());
    *server.body.borrow_mut().last_mut().unwrap() ^= 1;
    assert!(read(history(7, None), &mut output).is_err());
    assert!(output.is_empty());
    server.body.replace(sealed.clone());
    assert_eq!(
        read(history(7, Some(file.sha256)), &mut output).unwrap(),
        file
    );
    assert_eq!(output, plain);
    assert_eq!(
        *server.last_get.borrow(),
        format!("/v1/sync/roots/{root}/objects/{root}?entryId={entry}&revision=7")
    );
    assert!(reader.writer().files.borrow().is_empty());
    assert!(reader.0.tables.get(&entry.to_string()).is_none());
    assert_eq!(reader.0.cursor.get(), 0);
    assert_eq!(reader.budget().usage().reserved, 0.);
}

#[test]
fn whole_without_digest_recovers_a_verified_copy_after_interruption() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let root = id(3);
    let entry = id(2);
    let plain = b"saved before the crash".to_vec();
    let sealed = block_on(reader.cipher().encrypt_blob(&plain, &root.to_string())).unwrap();
    let revision = Revision {
        entry_id: entry,
        revision: 4,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::WholeV2(root)),
    };
    let encrypted = block_on(Local(&reader).seal_draft(
        revision,
        &Metadata {
            path: PATH.to_owned(),
            content_key_version: Some(KeyVersion::MIN),
            length: None,
            sha256: None,
        },
    ))
    .unwrap();
    let mut page = json!({"targetCursor":9,"hasMore":false,"entries":[{
        "entryId":entry,"updatedSeq":9,"updatedAt":8,"deleted":false,"revision":4,"encryptedMetadata":encrypted,
        "contentRef":{"rootId":root,"rootKind":"whole"},"rootCipherBytes":null
    }]});
    server.pages.borrow_mut().push_back(page.clone());
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 8);
    assert_eq!(server.gets.get(), 0);
    // A buffered host must identify an unaddressable response before GET.
    page["entries"][0]["rootCipherBytes"] = json!(u64::from(u32::MAX) + 1);
    server.pages.borrow_mut().push_back(page.clone());
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(
        reader.0.deferral.take(),
        Some(InstallDeferral::BufferUnavailable)
    );
    assert_eq!(reader.0.cursor.get(), 8);
    assert_eq!(server.gets.get(), 0);
    page["entries"][0]["rootCipherBytes"] = json!(sealed.len());
    server.body.replace(sealed);
    server.pages.borrow_mut().push_back(page.clone());
    block_on(reader.queue().pull(None)).unwrap();
    let installed = reader.state();
    assert_eq!(
        installed.base.hash,
        Some(digest(&FileDigest::of(&plain).sha256))
    );
    let mut journal = store::Record::empty(entry.to_string()).state();
    journal.remote = installed.remote.clone();
    block_on(
        reader
            .blocks()
            .persist(Some(installed.clone()), journal.into()),
    )
    .unwrap();
    for _ in 0..2 {
        reader.0.cursor.set(0);
        server.pages.borrow_mut().push_back(page.clone());
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.state(), installed);
        assert_eq!(reader.0.cursor.get(), 9);
        assert_eq!(server.gets.get(), 1);
    }
}

#[test]
fn failed_whole_read_cannot_hide_a_newer_revision_over_a_v2_base() {
    for snapshot in [false, true] {
        let server = Rc::default();
        let reader = Client::new(&server);
        reader.writer().compare_bytes.set(true);
        if snapshot {
            reader.0.upload_limit.set(8 << 20);
        }
        let entry = id(2).to_string();
        let old = b"installed by a v2 client";
        install_v2(&reader, old);
        let before = reader.state();
        for revision in [2, 3] {
            let root = id(5 + revision as u32).to_string();
            let plain = vec![revision as u8; 5];
            let mut sealed = block_on(reader.cipher().encrypt_blob(&plain, &root)).unwrap();
            let envelope = block_on(reader.cipher().encrypt_metadata(
                &sync_content::Metadata {
                    path: PATH.into(),
                    hash: Some(digest(&FileDigest::of(&plain).sha256)),
                },
                &sync_content::Context {
                    entry_id: &entry,
                    revision,
                    op: Operation::Upsert,
                    blob_id: Some(&root),
                },
            ))
            .unwrap();
            server.pages.borrow_mut().push_back(json!({"targetCursor":revision,"hasMore":false,"entries":[{
                "entryId":entry,"updatedSeq":revision,"updatedAt":8,"deleted":false,"revision":revision,"encryptedMetadata":envelope,
                "contentRef":{"rootId":root,"rootKind":"whole"},"rootCipherBytes":sealed.len()
            }]}));
            if revision == 2 {
                *sealed.last_mut().unwrap() ^= 1;
            }
            server.body.replace(sealed);
            let result = block_on(reader.queue().pull(None));
            if revision == 2 {
                assert!(result.is_err());
                assert_eq!(reader.state(), before);
                assert_eq!(reader.received(), old);
            } else {
                result.unwrap();
                assert_eq!(reader.0.cursor.get(), 3);
                assert_eq!(reader.received(), plain);
            }
        }
    }
}

fn install_v2(reader: &Client, bytes: &[u8]) {
    let blob = id(5).to_string();
    let mut state = installed(RemoteRow {
        entry_id: id(2).to_string(),
        path: Some(PATH.into()),
        revision: 1,
        v3: None,
        blob_id: Some(blob.clone()),
        deleted: false,
        updated_at: 1.,
        hash: Some(digest(&FileDigest::of(bytes).sha256)),
    });
    state.base.blob_id = Some(blob);
    reader.write(bytes);
    block_on(reader.blocks().persist(None, state)).unwrap();
}

pub(super) fn dispatch_v2(client: &Client) {
    let pending = client.state().dirty.unwrap();
    let op = Op::DispatchV2(vec![(pending.entry_id, pending.mutation_id)]);
    assert!(block_on(store::run(&client.0.tables, op)).unwrap());
}

pub(super) fn v2_replica() -> Client {
    let reader = Client::new(&Rc::default());
    install_v2(&reader, b"original");
    reader.0.cursor.set(1);
    reader
}

#[test]
fn remote_move_rechecks_an_untracked_save_on_a_v2_source_without_a_size() {
    let reader = v2_replica();
    let entry = id(2);
    let root = id(5);
    let envelope = block_on(Local(&reader).seal_draft(
        Revision {
            entry_id: entry,
            revision: 2,
            op: Operation::Upsert,
            content_ref: Some(ContentRef::WholeV2(root)),
        },
        &Metadata {
            path: "moved.md".into(),
            content_key_version: Some(KeyVersion::MIN),
            length: Some(8),
            sha256: Some(FileDigest::of(b"original").sha256),
        },
    ))
    .unwrap();
    reader.write(b"latest local save");
    reader.0.server.pages.borrow_mut().push_back(
        json!({"targetCursor":2,"hasMore":false,"entries":[{
            "entryId":entry,"updatedSeq":2,"updatedAt":8,"deleted":false,"revision":2,
            "encryptedMetadata":envelope, "contentRef":{"rootId":root,"rootKind":"whole"},
            "rootCipherBytes":sync_content::crypto::encrypted_blob_size(8)
        }]}),
    );
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"latest local save");
    assert!(!reader.writer().files.borrow().contains_key("moved.md"));
    assert_eq!(reader.0.cursor.get(), 1);
}

fn deletion(reader: &Client, entry: Id, revision: u64, path: &str, blob: Option<Id>) -> Value {
    let blob = blob.map(|id| id.to_string());
    let envelope = block_on(Local(reader).encrypt(
        path,
        None,
        sync_content::Context {
            entry_id: &entry.to_string(),
            revision,
            op: Operation::Delete,
            blob_id: blob.as_deref(),
        },
    ))
    .unwrap();
    json!({
        "entryId":entry,"updatedSeq":revision,"updatedAt":8,"deleted":true,"revision":revision,
        "blobId":blob,"encryptedMetadata":envelope,"contentRef":null,"rootCipherBytes":null
    })
}

fn pull_deletion(reader: &Client, item: &Value) -> Result<(), String> {
    reader.0.server.pages.borrow_mut().push_back(json!({
        "targetCursor":item["updatedSeq"],"hasMore":false,"entries":[item]
    }));
    block_on(reader.queue().pull(None))
}

#[test]
fn legacy_deletion_authenticates_optional_blob_without_retaining_content() {
    for blob in [None, Some(id(5))] {
        let reader = v2_replica();
        let item = deletion(&reader, id(2), 2, PATH, blob);
        for _ in 0..2 {
            reader.0.cursor.set(1);
            pull_deletion(&reader, &item).unwrap();
            assert_eq!(reader.0.cursor.get(), 2);
            assert!(reader.writer().files.borrow().is_empty());
            let state = reader.state();
            assert!(state.local.is_none());
            assert!(state.base.deleted);
            assert_eq!(state.base.revision, 2);
            assert!(state.base.blob_id.is_none());
            assert!(state.base.v3.unwrap().content_ref.is_none());
            assert!(state.remote.unwrap().blob_id.is_none());
            assert_eq!(reader.0.server.gets.get(), 0);
        }
    }
}

#[test]
fn legacy_deletion_rejects_swapped_context_and_live_metadata_before_touching_disk() {
    let reader = v2_replica();
    let before = reader.state();
    let entry = id(2).to_string();
    for (other, revision, op, blob, hash) in [
        (id(3), 2, Operation::Delete, None, None),
        (id(2), 3, Operation::Delete, None, None),
        (id(2), 2, Operation::Upsert, None, None),
        (id(2), 2, Operation::Delete, Some(id(5)), None),
        (id(2), 2, Operation::Delete, None, Some("unexpected")),
    ] {
        let blob = blob.map(|id| id.to_string());
        let mut item = deletion(&reader, id(2), 2, PATH, None);
        item["encryptedMetadata"] = json!(
            block_on(Local(&reader).encrypt(
                PATH,
                hash,
                sync_content::Context {
                    entry_id: &other.to_string(),
                    revision,
                    op,
                    blob_id: blob.as_deref()
                },
            ))
            .unwrap()
        );
        assert!(pull_deletion(&reader, &item).is_err());
        assert_eq!(reader.0.cursor.get(), 1);
        assert_eq!(reader.0.tables.get(&entry).unwrap().state(), before);
        assert_eq!(reader.received(), b"original");
    }
}

#[test]
fn legacy_deletion_authenticates_unknown_ids_without_touching_their_paths() {
    let reader = v2_replica();
    let before = reader.state();
    let mut unknown = deletion(&reader, id(3), 2, PATH, None);
    unknown["entryId"] = json!(id(4));
    assert!(pull_deletion(&reader, &unknown).is_err());
    assert_eq!(reader.0.cursor.get(), 1);
    unknown["entryId"] = json!(id(3));
    pull_deletion(&reader, &unknown).unwrap();
    assert_eq!(reader.0.cursor.get(), 2);
    assert!(reader.0.tables.get(&id(3).to_string()).is_none());
    assert_eq!(reader.state(), before);
    assert_eq!(reader.received(), b"original");
}

#[test]
fn legacy_deletion_after_a_rename_only_checks_the_installed_source() {
    // v2 may have sent the rename separately or deleted before pushing it.
    for revision in [2, 3] {
        let reader = v2_replica();
        let reused = "reused.md";
        reader.edit_at(id(4), reused, b"original");
        let owner = reader.0.tables.get(&id(4).to_string()).unwrap().state();
        let item = deletion(&reader, id(2), revision, reused, None);
        pull_deletion(&reader, &item).unwrap();
        assert_eq!(reader.0.cursor.get(), revision);
        assert!(!reader.writer().files.borrow().contains_key(PATH));
        assert_eq!(reader.writer().files.borrow()[reused], b"original");
        assert_eq!(
            reader.0.tables.get(&id(4).to_string()).unwrap().state(),
            owner
        );
    }
}

#[test]
fn legacy_deletion_after_an_unseen_restore_advances_without_touching_the_new_owner() {
    let reader = v2_replica();
    pull_deletion(&reader, &deletion(&reader, id(2), 2, PATH, None)).unwrap();
    reader.edit_at(id(4), PATH, b"original");
    let owner = reader.0.tables.get(&id(4).to_string()).unwrap().state();
    pull_deletion(&reader, &deletion(&reader, id(2), 4, PATH, None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 4);
    assert_eq!(reader.state().base.revision, 4);
    assert!(reader.state().base.deleted);
    assert_eq!(reader.received(), b"original");
    assert_eq!(
        reader.0.tables.get(&id(4).to_string()).unwrap().state(),
        owner
    );
}

#[test]
fn legacy_deletion_needs_a_complete_matching_v2_identity() {
    for blob in [None, Some(id(6).to_string())] {
        let reader = v2_replica();
        let previous = reader.state();
        let mut incomplete = previous.clone();
        incomplete.local.as_mut().unwrap().blob_id = blob;
        block_on(
            reader
                .blocks()
                .persist(Some(previous), incomplete.clone().into()),
        )
        .unwrap();
        pull_deletion(&reader, &deletion(&reader, id(2), 2, PATH, None)).unwrap();
        assert_eq!(reader.0.cursor.get(), 1);
        assert_eq!(reader.state(), incomplete);
        assert_eq!(reader.received(), b"original");
    }
}

#[test]
fn legacy_deletion_already_recorded_by_v2_is_idempotent_after_upgrade() {
    let reader = Client::new(&Rc::default());
    let row = RemoteRow {
        entry_id: id(2).to_string(),
        path: Some(PATH.into()),
        revision: 2,
        v3: None,
        blob_id: None,
        deleted: true,
        updated_at: 8.,
        hash: None,
    };
    let mut old = installed(row.clone());
    old.local = Some(Row {
        revision: None,
        ..Row::from(row)
    });
    block_on(reader.blocks().persist(None, old)).unwrap();
    let before = reader.state();
    reader.write(b"untracked");
    pull_deletion(&reader, &deletion(&reader, id(2), 2, PATH, None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 2);
    assert_eq!(reader.state(), before);
    pull_deletion(&reader, &deletion(&reader, id(2), 4, PATH, None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 4);
    assert_eq!(reader.state().base.revision, 4);
    assert_eq!(reader.received(), b"untracked");
}

#[test]
fn legacy_deletion_prices_an_unrecorded_size_and_replays_after_capture() {
    let reader = v2_replica();
    reader.0.upload_limit.set(8);
    let before = reader.state();
    assert_eq!(before.local.as_ref().unwrap().local_size, None);
    let item = deletion(&reader, id(2), 2, PATH, None);
    reader.write(b"modified");
    pull_deletion(&reader, &item).unwrap();
    assert_eq!(reader.received(), b"modified");
    assert_eq!(reader.state(), before);
    assert_eq!(reader.0.cursor.get(), 1);
    reader.write(b"original");
    reader
        .0
        .tables
        .faults
        .fail(crate::test_support::faults::Point::BeforeEntryCommit, 2);
    assert!(pull_deletion(&reader, &item).is_err());
    assert!(reader.writer().files.borrow().is_empty());
    assert_eq!(reader.state().local.unwrap().local_size, Some(8.));
    assert_eq!(reader.0.cursor.get(), 1);
    let restarted = Client::new(&reader.0.server);
    reader.0.tables.reopen_into(&restarted.0.tables);
    restarted.0.upload_limit.set(8);
    restarted.0.cursor.set(1);
    pull_deletion(&restarted, &item).unwrap();
    assert!(restarted.state().base.deleted);
    assert_eq!(restarted.0.cursor.get(), 2);
    assert_eq!(restarted.budget().usage().reserved, 0.);
}

#[test]
fn a_later_marker_batch_can_release_a_path_for_an_earlier_batch() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let old = Client::new(&server);
    old.write(b"original");
    block_on(
        old.blocks()
            .push(id(200), PATH, 0, FileDigest::of(b"original")),
    )
    .unwrap();
    server.page(33, true);
    block_on(reader.queue().pull(None)).unwrap();

    // The old ID sorts after 100 others, but its deletion is earlier.
    let mut removed = deletion(&reader, id(200), 2, PATH, None);
    removed["updatedSeq"] = json!(34);
    let mut entries = Vec::new();
    for n in 3..102 {
        let mut other = deletion(&reader, id(n), 2, "other.md", None);
        other["updatedSeq"] = json!(n + 32);
        entries.push(other);
    }
    let sender = Client::new(&server);
    sender.push(0, b"replacement").unwrap();
    let mut new = serde_json::to_value(server.remote()).unwrap();
    new["updatedSeq"] = json!(134);
    entries.push(new.clone());
    for item in entries.iter().chain([&removed]) {
        reader
            .0
            .markers
            .borrow_mut()
            .push(crate::execution::selection::Marker {
                entry_id: item["entryId"].as_str().unwrap().into(),
                revision: item["revision"].as_u64().unwrap(),
                path: if item["entryId"] == json!(id(2)) || item["entryId"] == json!(id(200)) {
                    PATH
                } else {
                    "other.md"
                }
                .into(),
            });
    }
    reader.0.cursor.set(134);
    for batch in [vec![], entries, vec![removed], vec![new]] {
        server
            .pages
            .borrow_mut()
            .push_back(json!({"targetCursor":134,"hasMore":false,"entries": batch}));
    }
    let mut queue = reader.queue();
    queue.read_only = true;
    block_on(queue.pull(None)).unwrap();
    assert_eq!(reader.received(), b"replacement");
    assert!(reader.0.markers.borrow().is_empty());
    assert_eq!(
        server.requests.borrow().last().unwrap()["entryIds"],
        json!([id(2)])
    );
}

fn hashless_whole() -> Client {
    let server = Rc::default();
    let reader = Client::new(&server);
    let entry = id(2);
    let base = RemoteRow {
        entry_id: entry.to_string(),
        path: Some(PATH.into()),
        revision: 1,
        v3: Some(Box::new(RevisionInfo {
            metadata_key_version: KeyVersion::MIN,
            content_key_version: Some(KeyVersion::MIN),
            content_ref: Some(ContentRef::WholeV2(id(4))),
            length: None,
        })),
        blob_id: None,
        hash: None,
        deleted: false,
        updated_at: 1.,
    };
    block_on(reader.blocks().persist(None, installed(base))).unwrap();
    reader.write(b"old whole file");
    reader
}

#[test]
fn an_unverified_live_whole_file_does_not_authorize_removal() {
    let reader = hashless_whole();
    let before = reader.state();
    let item = deletion(&reader, id(2), 2, PATH, None);
    pull_deletion(&reader, &item).unwrap();
    assert_eq!(reader.0.cursor.get(), 1);
    assert_eq!(reader.received(), b"old whole file");
    assert_eq!(reader.state(), before);
}

#[test]
fn an_upgraded_delete_does_not_need_a_digest_for_the_absent_whole_file() {
    let reader = hashless_whole();
    let entry = id(2);
    reader.change(None);
    let reader = stale::restart(&reader);
    assert!(reader.state().dirty.unwrap().queued_block());
    let item = deletion(&reader, entry, 2, PATH, None);
    pull_deletion(&reader, &item).unwrap();
    assert_eq!(reader.0.cursor.get(), 2);
    assert!(reader.writer().files.borrow().is_empty());
    let state = reader.state();
    assert!(state.dirty.is_none());
    assert!(state.base.deleted);
    assert_eq!(state.base.revision, 2);
    assert_eq!(reader.0.server.gets.get(), 0);
}

#[test]
fn an_unreadable_whole_draft_waits_for_new_evidence_without_scheduling_scans() {
    let reader = Client::new(&Rc::default());
    for (n, path, bytes) in [(2, PATH, b"old".as_slice()), (3, "peer.md", b"peer")] {
        reader.write_at(path, bytes);
        let write = block_on(
            reader
                .blocks()
                .new_draft(id(n), path, FileDigest::of(bytes)),
        )
        .unwrap();
        block_on(reader.blocks().write_block(write)).unwrap();
    }
    let mut row = reader.0.tables.get(&id(2).to_string()).unwrap();
    let reference = Some(ContentRef::WholeV2(id(4)));
    row.local_v3.as_mut().unwrap().content_ref = reference;
    row.pending_v3.clone_from(&row.local_v3);
    row.local_hash = None;
    row.pending_hash = None;
    row.pending_encrypted_metadata = Some(
        block_on(Local(&reader).seal_draft(
            Revision {
                entry_id: id(2),
                revision: 1,
                op: Operation::Upsert,
                content_ref: reference,
            },
            &Metadata {
                path: PATH.into(),
                content_key_version: Some(KeyVersion::MIN),
                length: Some(3),
                sha256: None,
            },
        ))
        .unwrap(),
    );
    let saved = row.state();
    assert!(saved.dirty.as_ref().unwrap().queued_block());
    assert!(
        block_on(store::run(
            &reader.0.tables,
            Op::Restore(vec![(row.entry_id.clone(), Some(row))])
        ))
        .unwrap()
    );
    reader.write(&[0; 512]);
    reader.0.upload_limit.set(64);
    let scans = Cell::new(0);
    let q = reader.queue();
    for expected in [1, 0] {
        let report = block_on(q.push_with_scan(
            vec![],
            || false,
            async || {
                scans.set(scans.get() + 1);
                Ok(())
            },
        ))
        .unwrap();
        assert_eq!(report.mutations_pushed, expected);
        assert!(!report.has_more);
        assert_eq!(scans.get(), 0);
        assert_eq!(reader.state(), saved);
    }
    assert_eq!(reader.0.server.commits.borrow().len(), 1);
}

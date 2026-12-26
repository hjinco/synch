use super::*;
use sync_content::v3::{MAX_BLOCK, OVERHEAD};

const ATTACHMENT: &str = "attachment.png";
const BYTES: &[u8] = b"longer than the note";

fn other_key() -> KeyVersion {
    KeyVersion::new(2).unwrap()
}

fn entry(
    reader: &Client,
    reference: Option<ContentRef<Id>>,
    key: KeyVersion,
    content_key: KeyVersion,
) -> Value {
    let revision = Revision {
        entry_id: id(3),
        revision: 1,
        op: if reference.is_some() {
            Operation::Upsert
        } else {
            Operation::Delete
        },
        content_ref: reference,
    };
    let (length, stored) = match reference {
        Some(ContentRef::Manifest(_)) => (Some(MAX_BLOCK as u64 + 1), Some(64)),
        Some(ContentRef::WholeV2(_)) => (
            Some(BYTES.len() as u64),
            Some(sync_content::crypto::encrypted_blob_size(BYTES.len())),
        ),
        Some(ContentRef::Block(_)) => (Some(BYTES.len() as u64), Some(BYTES.len() + OVERHEAD)),
        None => (None, None),
    };
    let meta = Metadata {
        path: ATTACHMENT.into(),
        content_key_version: reference.map(|_| content_key),
        length,
        sha256: reference.map(|_| FileDigest::of(BYTES).sha256),
    };
    let wire = block_on(
        reader
            .cipher()
            .v3(id(1), key)
            .seal_revision(revision, &meta),
    )
    .unwrap();
    json!({
        "entryId": id(3), "updatedSeq": 32, "revision": 1, "updatedAt": 8,
        "deleted": reference.is_none(), "contentRef": reference,
        "rootCipherBytes": stored, "encryptedMetadata": wire,
    })
}

fn deletion(reader: &Client, entry_id: Id, path: &str, key: KeyVersion) -> Value {
    let mut row = tombstone(31);
    let revision = Revision {
        entry_id,
        revision: 2,
        op: Operation::Delete,
        content_ref: None,
    };
    let metadata = Metadata {
        path: path.into(),
        content_key_version: None,
        length: None,
        sha256: None,
    };
    let cipher = reader.cipher().v3(id(1), key);
    row["entryId"] = json!(entry_id);
    row["encryptedMetadata"] = json!(block_on(cipher.seal_revision(revision, &metadata)).unwrap());
    row
}

fn upload(sender: &Client, entry_id: Id, path: &str, bytes: &[u8]) {
    sender.write_at(path, bytes);
    block_on(
        sender
            .blocks()
            .push(entry_id, path, 0, FileDigest::of(bytes)),
    )
    .unwrap();
}

fn serve_attachment(reader: &Client, key: KeyVersion) {
    let block = Block {
        id: id(4),
        length: BYTES.len() as u32,
        sha256: FileDigest::of(BYTES).sha256,
    };
    let cipher = reader.cipher().v3(id(1), key);
    reader
        .0
        .server
        .body
        .replace(block_on(cipher.seal_block(block, &BYTES.to_vec())).unwrap());
}

fn before_note(reader: &Client, item: Value) {
    reader.0.server.pages.borrow_mut()[0]["entries"]
        .as_array_mut()
        .unwrap()
        .insert(0, item);
}

#[test]
fn missing_keys_defer_only_the_affected_revision_before_any_content_request() {
    for reference in [
        None,
        Some(ContentRef::WholeV2(id(4))),
        Some(ContentRef::Block(id(4))),
        Some(ContentRef::Manifest(id(4))),
    ] {
        for metadata_missing in [true, false] {
            if reference.is_none() && !metadata_missing {
                continue;
            }
            let reader = Client::scheduled_reader();
            let key = if metadata_missing {
                other_key()
            } else {
                KeyVersion::MIN
            };
            let item = entry(&reader, reference, key, other_key());
            before_note(&reader, item);
            block_on(reader.queue().pull(None)).unwrap();
            assert_eq!(reader.received(), b"from scheduler");
            assert_eq!(reader.0.cursor.get(), 31);
            assert_eq!(reader.0.server.gets.get(), 1);
            assert!(reader.0.server.manifest.requests.borrow().is_empty());
            assert!(reader.0.tables.get(&id(3).to_string()).is_none());
            assert_eq!(reader.budget().usage().reserved, 0.);
        }
    }
}

#[test]
fn excluded_unpriced_whole_with_an_unavailable_content_key_still_leaves_a_gap() {
    let reader = Client::scheduled_reader();
    reader.0.excluded.replace(vec![ATTACHMENT.into()]);
    let mut item = entry(
        &reader,
        Some(ContentRef::WholeV2(id(4))),
        KeyVersion::MIN,
        other_key(),
    );
    item["rootCipherBytes"] = Value::Null;
    before_note(&reader, item);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"from scheduler");
    assert_eq!(reader.0.cursor.get(), 31);
    assert!(reader.0.markers.borrow().is_empty());
}

#[test]
fn missing_keys_cannot_mask_invalid_pages_or_failed_authentication() {
    for bad in [
        "timestamp",
        "size",
        "content length",
        "envelope",
        "tag",
        "unpriced whole",
        "deletion",
    ] {
        let reader = Client::scheduled_reader();
        let key = if matches!(bad, "tag" | "content length") {
            KeyVersion::MIN
        } else {
            other_key()
        };
        let mut item = entry(&reader, Some(ContentRef::Block(id(4))), key, other_key());
        match bad {
            "timestamp" => item["updatedAt"] = json!(-1),
            "size" => item["rootCipherBytes"] = json!(1),
            "content length" => item["rootCipherBytes"] = json!(OVERHEAD),
            "envelope" => item["encryptedMetadata"] = json!(r#"{"version":2,"keyVersion":2}"#),
            "tag" => item["revision"] = json!(2),
            "unpriced whole" => {
                item = entry(
                    &reader,
                    Some(ContentRef::WholeV2(id(4))),
                    KeyVersion::MIN,
                    KeyVersion::MIN,
                );
                item["rootCipherBytes"] = Value::Null;
                item["revision"] = json!(2);
            }
            "deletion" => {
                item = tombstone(32);
                item["encryptedMetadata"] = json!("malformed");
            }
            _ => unreachable!(),
        }
        before_note(&reader, item);
        assert!(block_on(reader.queue().pull(None)).is_err(), "{bad}");
        assert_eq!(reader.0.cursor.get(), 0);
        assert!(reader.writer().files.borrow().is_empty());
        assert_eq!(reader.0.server.gets.get(), 0);
    }
}

#[test]
fn blocked_attachment_across_pages_retries_without_downloading_the_note_twice() {
    let reader = Client::scheduled_reader();
    let server = &reader.0.server;
    reader.0.upload_limit.set(16);
    // Fill the page with authenticated deletions for IDs this replica never installed.
    let mut first: Vec<_> = (10..109)
        .map(|n| deletion(&reader, id(n), &format!("{n}.md"), KeyVersion::MIN))
        .collect();
    let item = entry(
        &reader,
        Some(ContentRef::Block(id(4))),
        KeyVersion::MIN,
        KeyVersion::MIN,
    );
    first.push(item.clone());
    let note = server.pages.borrow()[0]["entries"][0].clone();
    server.pages.borrow_mut().push_front(json!({
        "targetCursor":33,"hasMore":true,"entries":first,
        "nextAfter":{"updatedSeq":32,"entryId":id(3)}
    }));
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"from scheduler");
    assert_eq!(reader.0.cursor.get(), 31);
    assert_eq!(server.requests.borrow()[1]["targetCursor"], 33);
    assert_eq!(server.gets.get(), 1);
    assert!(!reader.writer().files.borrow().contains_key(ATTACHMENT));

    reader.0.upload_limit.set(64);
    serve_attachment(&reader, KeyVersion::MIN);
    server
        .pages
        .borrow_mut()
        .push_back(json!({"targetCursor":33,"hasMore":false,"entries":[item,note]}));
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(server.requests.borrow()[2]["sinceCursor"], 31);
    assert_eq!(reader.0.cursor.get(), 33);
    assert_eq!(server.gets.get(), 2);
    assert_eq!(reader.writer().files.borrow()[ATTACHMENT], BYTES);
    assert_eq!(reader.received(), b"from scheduler");
}

#[test]
fn targeted_read_with_a_missing_key_never_moves_the_global_cursor() {
    let reader = Client::scheduled_reader();
    reader.0.cursor.set(17);
    before_note(&reader, entry(&reader, None, other_key(), other_key()));
    let page = reader.0.server.pages.borrow()[0].clone();
    let ids = vec![id(2).to_string(), id(3).to_string()];
    block_on(reader.queue().pull(Some(ids))).unwrap();
    assert_eq!(reader.received(), b"from scheduler");
    assert_eq!(reader.0.cursor.get(), 17);
    assert_eq!(reader.0.server.requests.borrow()[0]["sinceCursor"], 0);
    reader.0.server.pages.borrow_mut().push_back(page);
    let mut replica = reader.queue();
    replica.read_only = true;
    assert!(
        block_on(replica.pull(None))
            .unwrap_err()
            .contains("Pull incomplete")
    );
    assert_eq!(reader.0.cursor.get(), 31);
    assert_eq!(reader.0.server.gets.get(), 1);
}

#[test]
fn pending_delete_keeps_the_path_occupied_without_blocking_a_third_entry() {
    let server = Rc::default();
    let sender = Client::new(&server);
    let reader = Client::new(&server);
    upload(&sender, id(3), ATTACHMENT, b"kept");
    server.page(30, true);
    block_on(reader.queue().pull(None)).unwrap();
    let original = reader.0.tables.get(&id(3).to_string()).unwrap().state();

    let deletion = deletion(&reader, id(3), ATTACHMENT, other_key());
    let second = Client::new(&server);
    second.0.next.set(500);
    upload(&second, id(5), ATTACHMENT, BYTES);
    let mut replacement = serde_json::to_value(server.remote()).unwrap();
    replacement["updatedSeq"] = json!(32);
    sender.push(0, b"independent").unwrap();
    server.page(33, true);
    before_note(&reader, replacement);
    before_note(&reader, deletion);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 30);
    assert_eq!(reader.writer().files.borrow()[ATTACHMENT], b"kept");
    assert_eq!(
        reader.0.tables.get(&id(3).to_string()).unwrap().state(),
        original
    );
    assert!(reader.0.tables.get(&id(5).to_string()).is_none());
    assert_eq!(reader.received(), b"independent");
    assert_eq!(server.gets.get(), 2);
}

#[test]
fn unpriced_legacy_merge_base_preserves_the_edit_and_allows_an_independent_note() {
    use crate::execution::mutation::Writer as _;
    let server = Rc::default();
    let reader = Client::new(&server);
    let sender = Client::new(&server);
    let root = id(8);
    let blob = root.to_string();
    let plain = b"base".to_vec();
    let encrypted = block_on(Local(&reader).encrypt(
        PATH,
        Some(&digest(&FileDigest::of(&plain).sha256)),
        sync_content::Context {
            entry_id: &id(2).to_string(),
            revision: 1,
            op: Operation::Upsert,
            blob_id: Some(&blob),
        },
    ))
    .unwrap();
    let reference = ContentRef::WholeV2(root);
    let bytes = block_on(reader.cipher().encrypt_blob(&plain, &blob)).unwrap();
    server
        .pages
        .borrow_mut()
        .push_back(json!({"targetCursor":31,"hasMore":false,"entries":[{
            "entryId":id(2),"updatedSeq":31,"revision":1,"updatedAt":8,"deleted":false,
            "contentRef":reference,"rootCipherBytes":bytes.len(),"encryptedMetadata":encrypted
        }]}));
    server.body.replace(bytes);
    block_on(reader.queue().pull(None)).unwrap();
    reader.edit(b"mine");
    let before = reader.state();
    server.history.replace(Some(json!({
        "entryId":id(2),"hasMore":false,"versions":[{
            "versionId":"v1","op":"upsert","reason":"auto","sourceRevision":1,
            "contentRef":reference,"rootCipherBytes":null,"encryptedMetadata":encrypted,"capturedAt":8
        }]
    })));
    sender.push(0, b"base").unwrap();
    sender.push(1, b"theirs").unwrap();
    let mut changed = serde_json::to_value(server.remote()).unwrap();
    changed["updatedSeq"] = json!(32);
    let note = "another.md";
    upload(&sender, id(3), note, b"ok");
    server.page(33, true);
    before_note(&reader, changed);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 31);
    assert_eq!(reader.received(), b"mine");
    assert_eq!(reader.state(), before);
    assert_eq!(reader.writer().files.borrow()[note], b"ok");
    assert_eq!(server.gets.get(), 2);
}

#[test]
fn retry_with_the_required_key_closes_the_gap() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let key = other_key();
    let item = entry(&reader, Some(ContentRef::Block(id(4))), key, key);
    let page = json!({"targetCursor":32,"hasMore":false,"entries":[item]});
    server.pages.borrow_mut().extend([page.clone(), page]);
    serve_attachment(&reader, key);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 31);
    assert_eq!(server.gets.get(), 0);
    let mut retry = reader.queue();
    retry.blocks.version = key;
    block_on(retry.pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 32);
    assert_eq!(reader.writer().files.borrow()[ATTACHMENT], BYTES);
    assert_eq!(server.gets.get(), 1);
}

#[test]
fn a_foreground_save_can_pause_a_scheduled_pull_only_after_a_gap_free_page() {
    use crate::driver::{Action, Completed, Schedule, Work};
    for gap in [false, true] {
        let reader = Client::scheduled_reader();
        let server = &reader.0.server;
        let first: Vec<_> = (10..110)
            .map(|n| {
                let key = if gap && n == 10 {
                    other_key()
                } else {
                    KeyVersion::MIN
                };
                deletion(&reader, id(n), &format!("{n}.md"), key)
            })
            .collect();
        server.pages.borrow_mut().push_front(json!({
            "targetCursor":33,"hasMore":true,"entries":first,
            "nextAfter":{"updatedSeq":31,"entryId":id(109)}
        }));
        let mut schedule = Schedule::default();
        schedule.start().unwrap();
        let generation = schedule.status().generation;
        schedule.queue(Work::Pull);
        assert_eq!(schedule.begin_batch(generation), Some(Action::Pull));
        schedule.saved(PATH);
        let schedule = RefCell::new(schedule);
        let mut queue = reader.queue();
        queue.schedule = Some(&schedule);
        block_on(queue.pull(None)).unwrap();
        assert_eq!(reader.0.cursor.get(), 30);
        assert_eq!(server.gets.get(), u32::from(gap));
        let mut s = schedule.borrow_mut();
        assert_eq!(s.pull_paused(), !gap);
        if !gap {
            assert!(matches!(
                s.advance_batch(generation, Completed::Pull),
                Some(Action::Push { .. })
            ));
            drop(s);
            // The unseen next page owns PATH under a different identity.
            reader.edit_at(id(130), PATH, b"local");
            let pushed = block_on(queue.push(vec![], || false)).unwrap();
            assert!(pushed.has_more);
            assert_eq!(pushed.mutations_pushed, 0);
            assert_eq!(server.commits.borrow().len(), 1);
            let mut s = schedule.borrow_mut();
            s.advance_batch(
                generation,
                Completed::Push {
                    has_more: true,
                    should_pull_after_push: false,
                    stop_reason: None,
                },
            );
            assert_eq!(s.begin_batch(generation), Some(Action::Pull));
            drop(s);
            // A newer lookup finds history for the local ID. It cannot
            // be retired as an independent, never-published create.
            let mut history = deletion(&reader, id(130), PATH, KeyVersion::MIN);
            history["updatedSeq"] = json!(34);
            server.pages.borrow_mut().push_back(json!({
                "targetCursor":34, "hasMore":false, "entries":[history],
            }));
            block_on(queue.pull(None)).unwrap();
            assert_eq!(server.requests.borrow()[1]["sinceCursor"], 30);
            assert_eq!(server.requests.borrow()[2]["entryIds"], json!([id(130)]));
            assert_eq!(reader.received(), b"local");
            assert!(
                reader
                    .0
                    .tables
                    .get(&id(130).to_string())
                    .unwrap()
                    .has_pending()
            );
            assert!(reader.0.cursor.get() < 33);
        } else {
            assert_eq!(reader.received(), b"from scheduler");
        }
    }
}

#[test]
fn a_successful_foreground_save_resumes_a_yielding_pull_across_a_cursor_gap() {
    use crate::driver::{Action, Completed, Schedule, Work};
    let server = Rc::default();
    let client = Client::new(&server);
    client.push(0, b"original").unwrap();
    let old = client.state();
    client.write(b"saved");
    let mut next = old.clone().into();
    block_on(
        client
            .blocks()
            .draft_edit(&mut next, id(2), PATH, FileDigest::of(b"saved")),
    )
    .unwrap();
    let edit = PushWrite::observed(Some(old), next, false).queue_block();
    block_on(client.blocks().write_block(edit)).unwrap();
    client.0.cursor.set(30);
    let mut s = Schedule::default();
    s.start().unwrap();
    let run = s.status().generation;
    s.queue(Work::Pull);
    assert_eq!(s.begin_batch(run), Some(Action::Pull));
    s.saved(PATH);
    assert!(s.pause_for_saves());
    assert!(matches!(
        s.advance_batch(run, Completed::Pull),
        Some(Action::Push { .. })
    ));
    let schedule = RefCell::new(s);
    let mut queue = client.queue();
    queue.schedule = Some(&schedule);
    let result = block_on(queue.push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert!(result.has_more);
    assert_eq!(client.0.cursor.get(), 30);
    assert_eq!(result.cursor, 33);
    let mut s = schedule.borrow_mut();
    assert_eq!(
        s.advance_batch(
            run,
            Completed::Push {
                has_more: result.has_more,
                should_pull_after_push: result.should_pull_after_push,
                stop_reason: result.stop_reason,
            }
        ),
        None
    );
    assert_eq!(s.begin_batch(run), Some(Action::Pull));
    s.saved("next.md");
    assert!(s.pause_for_saves());
}

#[test]
fn a_recovery_fence_during_get_holds_publication_and_the_cursor() {
    for path in [PATH, SETTING] {
        let server = Rc::default();
        let reader = Client::new(&server);
        reader.0.upload_limit.set(u32::MAX.into());
        upload(&Client::new(&server), id(3), path, BYTES);
        server.page(33, true);
        server.defer_on_get.set(Some(id(3)));
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(server.gets.get(), 1);
        assert_eq!(reader.0.cursor.get(), 32);
        assert!(!reader.writer().files.borrow().contains_key(path));
        assert!(reader.0.tables.get(&id(3).to_string()).is_none());

        reader.0.coordinator.deferred_recovery(Default::default());
        server.page(33, true);
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.writer().files.borrow()[path], BYTES);
        assert_eq!(reader.0.cursor.get(), 33);
    }
}

#[test]
fn completing_the_previous_install_can_postpone_the_next_delete() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let sender = Client::new(&server);
    upload(&sender, id(3), ATTACHMENT, BYTES);
    server.page(29, true);
    block_on(reader.queue().pull(None)).unwrap();

    sender.push(0, b"first").unwrap();
    server.page(31, false);
    let mut first = serde_json::to_value(server.remote()).unwrap();
    first["updatedSeq"] = json!(30);
    let last = deletion(&reader, id(3), ATTACHMENT, KeyVersion::MIN);
    server.pages.borrow_mut()[0]["entries"] = json!([first, last]);
    let report = |progress: crate::Progress| {
        if progress.completed_entries == 1 {
            reader
                .0
                .coordinator
                .deferred_recovery([id(3).to_string()].into());
        }
        Ok(())
    };
    let mut queue = reader.queue();
    queue.report = &report;
    block_on(queue.pull(None)).unwrap();
    assert!(reader.0.coordinator.recovery_pending(&id(3).to_string()));
    assert_eq!(reader.received(), b"first");
    assert_eq!(reader.0.cursor.get(), 30);
    assert_eq!(reader.writer().files.borrow()[ATTACHMENT], BYTES);
    reader.0.coordinator.deferred_recovery(Default::default());
    server.page(31, false);
    server.pages.borrow_mut()[0]["entries"] = json!([last]);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 31);
    assert!(!reader.writer().files.borrow().contains_key(ATTACHMENT));
}

#[test]
fn a_fence_during_a_staged_get_leaves_the_early_journal_for_replay() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let bytes = manifests::sample();
    Client::new(&server).push(0, &bytes).unwrap();
    server.page(33, true);
    server.defer_on_get.set(Some(id(2)));
    block_on(reader.queue().pull(None)).unwrap();
    assert!(reader.0.coordinator.recovery_pending(&id(2).to_string()));
    assert_eq!(reader.0.cursor.get(), 32);
    assert!(!reader.writer().files.borrow().contains_key(PATH));
    assert_eq!(reader.state().base.revision, 0);
    assert_eq!(reader.state().remote.unwrap().revision, 1);
    reader.0.coordinator.deferred_recovery(Default::default());
    server.page(33, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), bytes);
    assert_eq!(reader.0.cursor.get(), 33);
}

use super::{legacy::v2_replica, stale::restart, *};

fn echo(client: &Client, size: usize) -> Value {
    legacy::dispatch_v2(client);
    let p = client.state().dirty.unwrap();
    let mut row = json!({
        "entryId": p.entry_id, "updatedSeq": 2, "updatedAt": 10,
        "revision": p.base_revision + 1, "encryptedMetadata": p.encrypted_metadata,
        "deleted": p.op == Operation::Delete
    });
    if let Some(blob) = p.blob_id {
        row["contentRef"] = json!({"rootKind":"whole","rootId":blob});
        row["rootCipherBytes"] = json!(sync_content::crypto::encrypted_blob_size(size));
    }
    row
}

fn page(client: &Client, row: &Value) {
    client.0.server.pages.borrow_mut().push_back(json!({
        "targetCursor":2,"hasMore":false,"entries":[row]
    }));
}

#[test]
fn accepted_v2_edit_survives_offline_scan_and_rebases_the_latest_save_once() {
    for late in [false, true] {
        let a = v2_replica();
        a.edit(b"submitted");
        let head = echo(&a, 9);
        let saved = a.state();
        if late {
            a.write(b"latest save");
        }
        let a = restart(&a);
        scan::scan(&a);
        assert_eq!(a.state(), saved);
        for _ in 0..2 {
            page(&a, &head);
            block_on(a.queue().pull(Some(vec![id(2).to_string()]))).unwrap();
            assert_eq!(a.state().base.revision, 2);
            assert_eq!(a.state().base.hash, saved.local.as_ref().unwrap().hash);
            assert_eq!(a.state().dirty.is_some(), late);
        }
        let server = &a.0.server;
        assert_eq!((server.gets.get(), server.puts.get()), (0, 0));
        assert!(server.commits.borrow().is_empty());
        if late {
            let p = a.state().dirty.unwrap();
            assert!(p.queued_block);
            assert_eq!(p.base_revision, 2);
            assert_eq!(a.received(), b"latest save");
            assert_eq!(
                block_on(a.queue().push(vec![], || false))
                    .unwrap()
                    .mutations_pushed,
                1
            );
            assert_eq!(server.commit.borrow()["baseRevision"], 2);
        }
    }
}

#[test]
fn push_first_recognizes_a_lost_v2_create_reply_without_republishing() {
    let a = Client::new(&Rc::default());
    a.edit(b"created");
    let head = echo(&a, 7);
    let a = restart(&a);
    page(&a, &head);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 0);
    assert_eq!(a.0.cursor.get(), 0);
    assert_eq!(a.state().base.revision, 1);
    assert!(a.state().dirty.is_none());
    assert!(a.0.server.commits.borrow().is_empty());
    assert_eq!(a.0.server.puts.get(), 0);
}

#[test]
fn accepted_v2_delete_and_rename_recover_on_either_drain() {
    for delete in [false, true] {
        for push in [false, true] {
            let a = v2_replica();
            let to = "new.md";
            a.change((!delete).then_some((to, b"original")));
            let head = echo(&a, 8);
            let a = restart(&a);
            page(&a, &head);
            if push {
                block_on(a.queue().push(vec![], || false)).unwrap();
            } else {
                block_on(a.queue().pull(None)).unwrap();
                assert_eq!(a.0.cursor.get(), 2);
            }
            let state = a.state();
            assert_eq!(state.base.revision, 2);
            assert_eq!(state.base.deleted, delete);
            assert!(state.dirty.is_none());
            if !delete {
                assert_eq!(state.base.path.as_deref(), Some(to));
            }
            assert!(a.0.server.commits.borrow().is_empty());
            assert_eq!(a.0.server.puts.get(), 0);
        }
    }
}

#[test]
fn push_first_schedules_a_pull_for_a_competing_revision_of_an_unsent_v2_edit() {
    let a = v2_replica();
    a.edit(b"remote");
    let head = echo(&a, 6);
    a.edit(b"local");
    let saved = a.state();
    assert!(saved.dirty.as_ref().unwrap().queued_v2);
    page(&a, &head);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert!(result.should_pull_after_push && result.has_more);
    assert_eq!(result.stale_mutations[0].base_revision, 1);
    page(&a, &head);
    block_on(a.queue().pull(None)).unwrap();
    assert_eq!(a.state(), saved);
    assert_eq!(a.0.markers.borrow()[0].revision, 2);
    assert_eq!(a.0.server.puts.get(), 0);
}

#[test]
fn uncertain_v2_outcome_keeps_original_intent_and_does_not_block_an_independent_create() {
    let a = v2_replica();
    a.edit(b"uncertain");
    legacy::dispatch_v2(&a);
    let saved = a.state();
    a.edit(b"different");
    let head = echo(&a, 9);
    block_on(a.blocks().persist(Some(a.state()), saved.clone().into())).unwrap();
    a.write(b"latest");
    let a = restart(&a);
    a.edit_at(id(3), "independent.md", b"unrelated");
    page(&a, &head);
    block_on(a.queue().pull(None)).unwrap();
    assert_eq!(a.0.cursor.get(), 1);
    page(&a, &head);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(*a.0.server.commits.borrow(), [json!(id(3))]);
    assert_eq!(a.state(), saved);
    assert_eq!(a.received(), b"latest");
}

#[test]
fn a_v2_delete_after_an_unsent_rename_preserves_a_recreated_file() {
    let a = v2_replica();
    a.change(Some(("new.md", b"original")));
    a.change(None);
    let head = echo(&a, 0);
    let a = restart(&a);
    a.write_at("new.md", b"recreated");
    scan::scan(&a);
    page(&a, &head);
    block_on(a.queue().pull(None)).unwrap();
    assert_eq!(a.0.cursor.get(), 2);
    assert!(a.state().base.deleted);
    assert!(a.state().dirty.is_none());
    let copy = block_on(store::local_at(&a.0.tables, "new.md"))
        .unwrap()
        .unwrap();
    assert_ne!(copy.entry_id, id(2).to_string());
    assert_eq!(
        copy.hash,
        Some(digest(&FileDigest::of(b"recreated").sha256))
    );
    assert!(
        a.0.tables
            .get(&copy.entry_id)
            .unwrap()
            .state()
            .editable_v3()
    );
    assert!(a.0.server.commits.borrow().is_empty());
}

#[test]
fn a_small_edit_can_follow_an_accepted_v2_upload_larger_than_the_current_budget() {
    let a = v2_replica();
    a.edit(&[1; 5000]);
    let head = echo(&a, 5000);
    let a = restart(&a);
    a.0.upload_limit.set(20);
    a.write(b"new");
    a.0.cursor.set(2);
    page(&a, &head);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert!(result.has_more);
    assert_eq!(result.mutations_pushed, 0);
    assert_eq!(a.state().base.revision, 2);
    let p = a.state().dirty.unwrap();
    assert!(p.queued_block);
    assert_eq!(p.hash, Some(digest(&FileDigest::of(b"new").sha256)));
}

#[test]
fn deferred_local_recovery_precedes_both_directions_of_an_upgrade() {
    let a = v2_replica();
    a.edit(b"accepted");
    let head = echo(&a, 8);
    let saved = a.state();
    a.0.coordinator
        .deferred_recovery([saved.entry_id.clone()].into());
    page(&a, &head);
    block_on(a.queue().pull(None)).unwrap();
    assert_eq!(a.0.cursor.get(), 1);
    assert_eq!(
        block_on(a.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        0
    );
    assert_eq!(a.0.server.requests.borrow().len(), 1);
    assert_eq!(a.state(), saved);
    a.0.coordinator.deferred_recovery(Default::default());
    page(&a, &head);
    block_on(a.queue().pull(None)).unwrap();
    assert_eq!(a.state().base.revision, 2);
    assert_eq!(a.0.cursor.get(), 2);
}

#[test]
fn an_unsent_v2_create_uses_the_live_bytes_after_an_offline_upgrade() {
    for latest in [b"second".as_slice(), b"another save"] {
        let client = Client::new(&Rc::default());
        client.edit(b"before");
        let saved = client.state();
        let client = restart(&client);
        client.write(latest);
        scan::scan(&client);
        assert_eq!(
            client.state().dirty.unwrap().hash,
            Some(digest(&FileDigest::of(latest).sha256))
        );
        client.0.server.page(32, false);
        let result = block_on(client.queue().push(vec![], || false)).unwrap();
        assert_eq!(result.mutations_pushed, 1);
        assert_eq!(
            client.state().base.hash,
            Some(digest(&FileDigest::of(latest).sha256))
        );
        assert_eq!(client.state().base.revision, 1);
        assert_ne!(
            client.0.server.commit.borrow()["mutationId"],
            saved.dirty.unwrap().mutation_id
        );
    }
}

#[test]
fn an_accepted_rename_releases_its_old_name_for_a_new_file() {
    let a = v2_replica();
    a.change(Some(("new.md", b"original")));
    let head = echo(&a, 8);
    let a = restart(&a);
    a.write(b"another note");
    scan::scan(&a);
    page(&a, &head);
    block_on(a.queue().pull(None)).unwrap();
    assert_eq!(a.0.cursor.get(), 2);
    assert_eq!(a.state().base.path.as_deref(), Some("new.md"));
    assert!(a.state().dirty.is_none());
    scan::scan(&a);
    let other = block_on(store::local_at(&a.0.tables, PATH))
        .unwrap()
        .unwrap();
    assert_ne!(other.entry_id, id(2).to_string());
    assert_eq!(a.received(), b"another note");
    assert_eq!(a.writer().files.borrow()["new.md"], b"original");
    assert!(a.0.server.commits.borrow().is_empty());
}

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

fn retain(client: &Client, rows: &[Value]) {
    let versions: Vec<_> = rows
        .iter()
        .enumerate()
        .map(|(i, row)| {
            json!({
                "versionId":id(40 + i as u32), "sourceRevision":row["revision"],
                "op":if row["deleted"] == true { "delete" } else { "upsert" },
                "encryptedMetadata":row["encryptedMetadata"], "contentRef":row["contentRef"],
                "rootCipherBytes":row["rootCipherBytes"], "reason":"auto", "capturedAt":10,
            })
        })
        .collect();
    client.0.server.history.replace(Some(json!({
        "entryId":id(2), "versions":versions, "hasMore":false,
    })));
}

fn newer_head(client: &Client, revision: u64) {
    let writer = Client::new(&client.0.server);
    writer.0.next.set(300);
    for base in 0..revision {
        writer.push(base, b"their latest save").unwrap();
    }
    client.0.server.commits.borrow_mut().clear();
}

#[test]
fn a_retained_v2_reply_precedes_a_newer_head_without_resending_the_old_change() {
    for operation in ["create", "edit", "delete"] {
        let client = if operation == "create" {
            Client::new(&Rc::default())
        } else {
            v2_replica()
        };
        if operation == "delete" {
            client.change(None);
        } else {
            client.edit(b"submitted");
        }
        let accepted = echo(&client, 9);
        let saved = client.state();
        let revision = saved.base.revision + 2;
        let server = &client.0.server;
        newer_head(&client, revision);
        let puts = server.puts.get();
        let client = restart(&client);
        server.page(3, true);
        let result = block_on(client.queue().push(vec![], || false)).unwrap();
        assert!(result.should_pull_after_push);
        assert_eq!(result.mutations_pushed, 0);
        // The latest revision alone cannot establish what happened to ours.
        server.page(3, true);
        block_on(client.queue().pull(None)).unwrap();
        assert_eq!(client.state(), saved);
        assert_eq!(client.0.cursor.get(), 2); // Stop just before the unresolved entry.
        assert_eq!(client.0.markers.borrow()[0].revision, revision);
        retain(&client, &[accepted]);
        let client = restart(&client);
        server.page(3, true);
        block_on(client.queue().pull(None)).unwrap();
        assert_eq!(client.0.cursor.get(), 3);
        assert_eq!(client.state().base.revision, revision);
        assert!(client.state().dirty.is_none());
        assert!(client.0.markers.borrow().is_empty());
        assert_eq!(client.received(), b"their latest save");
        assert_eq!(client.writer().files.borrow().len(), 1);
        assert_eq!(server.puts.get(), puts);
        assert!(server.commits.borrow().is_empty());
    }
}

#[test]
fn targeted_legacy_recovery_replays_the_known_head_after_an_interrupted_state_write() {
    use crate::test_support::faults::Point;
    for lost_reply in [false, true] {
        let client = v2_replica();
        let revision = if lost_reply {
            client.edit(b"submitted");
            retain(&client, &[echo(&client, 9)]);
            3
        } else {
            client.change(None);
            legacy::dispatch_v2(&client);
            retain(&client, &[conversion::head(&client)]);
            2
        };
        newer_head(&client, revision);
        let server = &client.0.server;
        let client = restart(&client);
        // The incremental cursor already covers the entry. Only a targeted
        // pull can install its latest version after a crash.
        client.0.cursor.set(3);
        server.page(3, true);
        client.0.tables.faults.fail(Point::EntryStored, 1);
        assert!(block_on(client.queue().pull(Some(vec![id(2).to_string()]))).is_err());
        let client = restart(&client);
        assert_eq!(client.state().base.revision, revision - 1);
        assert_eq!(client.state().dirty.is_some(), !lost_reply);
        assert_eq!(client.0.markers.borrow()[0].revision, revision);
        assert_eq!(
            block_on(client.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            0
        );
        server.page(3, false);
        server.page(3, true);
        block_on(client.queue().pull(None)).unwrap();
        assert_eq!(client.state().base.revision, revision);
        assert_eq!(client.received(), b"their latest save");
        assert!(client.state().dirty.is_none());
        assert!(client.0.markers.borrow().is_empty());
        assert!(server.commits.borrow().is_empty());
    }
}

#[test]
fn unrecoverable_heads_do_not_block_a_later_file_during_legacy_preflight() {
    let other = v2_replica();
    other.edit(b"remote");
    let mut unpriced = echo(&other, 6);
    unpriced["rootCipherBytes"] = Value::Null;
    let other = v2_replica();
    other.change(Some((".obsidian/workspace.json", b"original")));
    let private = echo(&other, 8);
    let revision = Revision {
        entry_id: id(2),
        revision: 2,
        op: Operation::Delete,
        content_ref: None,
    };
    let wire = block_on(
        other
            .cipher()
            .v3(id(1), KeyVersion::new(2).unwrap())
            .seal_revision(
                revision,
                &Metadata {
                    path: PATH.into(),
                    content_key_version: None,
                    length: None,
                    sha256: None,
                },
            ),
    )
    .unwrap();
    let unavailable = json!({
        "entryId":id(2), "revision":2, "deleted":true, "updatedAt":10,
        "updatedSeq":2, "encryptedMetadata":wire,
    });
    for remote in [unpriced, unavailable, private] {
        let client = v2_replica();
        client.change(None);
        legacy::dispatch_v2(&client);
        let saved = client.state();
        let client = restart(&client);
        client.edit_at(id(3), "independent.md", b"unrelated");
        page(&client, &remote);
        client.0.server.page(2, false);
        let pushed = block_on(client.queue().push(vec![id(2).to_string()], || false)).unwrap();
        assert!(pushed.stale_mutations.is_empty());
        assert_eq!(pushed.mutations_pushed, 1);
        assert_eq!(*client.0.server.commits.borrow(), [json!(id(3))]);
        assert_eq!(client.state(), saved);
        assert!(client.0.markers.borrow().is_empty());
    }
}

#[test]
fn a_legacy_collision_name_does_not_authorize_writing_the_original_path() {
    const COPY: &str = "notes/private.sync-conflict-20260102-030405.md";
    for remote_rename in [false, true] {
        let client = v2_replica();
        let mut history = vec![conversion::head(&client)];
        if remote_rename {
            let other = v2_replica();
            other.change(Some(("moved.md", b"original")));
            let moved = echo(&other, 8);
            assert_eq!(moved["contentRef"], history[0]["contentRef"]);
            history.push(moved);
        }
        let revision = history.len() as u64 + 1;
        let saved = client.state();
        let mut renamed = saved.clone();
        renamed.base.path = Some(COPY.into());
        renamed.remote.as_mut().unwrap().path = Some(COPY.into());
        renamed.local.as_mut().unwrap().path = Some(COPY.into());
        block_on(client.blocks().persist(Some(saved), renamed.into())).unwrap();
        client.write(b"unrelated file");
        client.edit_at(id(2), COPY, b"unpublished change");
        legacy::dispatch_v2(&client);
        let saved = client.state();
        newer_head(&client, revision);
        retain(&client, &history);
        let client = restart(&client);
        client.0.server.page(revision, true);
        block_on(client.queue().pull(None)).unwrap();
        assert_eq!(client.state(), saved);
        assert_eq!(client.0.cursor.get(), revision - 1);
        assert_eq!(client.0.markers.borrow()[0].revision, revision);
        assert_eq!(client.received(), b"unrelated file");
        assert_eq!(client.writer().files.borrow()[COPY], b"unpublished change");
    }
}

#[test]
fn a_remote_rename_cannot_bypass_an_unpriced_retained_base() {
    let client = v2_replica();
    let mut original = conversion::head(&client);
    original["rootCipherBytes"] = Value::Null;
    retain(&client, &[original]);
    client.edit(b"offline");
    legacy::dispatch_v2(&client);
    let saved = client.state();
    let other = v2_replica();
    other.change(Some(("moved.md", b"original")));
    let moved = echo(&other, 8);
    page(&client, &moved);
    block_on(client.queue().pull(None)).unwrap();
    assert_eq!(client.state(), saved);
    assert_eq!(client.0.cursor.get(), 1);
    assert_eq!(client.received(), b"offline");
    assert!(!client.writer().files.borrow().contains_key("moved.md"));
    assert_eq!(client.0.markers.borrow()[0].revision, 2);
}

#[test]
fn an_unmarked_delete_waits_for_the_authenticated_original_before_reconciliation() {
    let client = v2_replica();
    let original = conversion::head(&client);
    client.change(None);
    legacy::dispatch_v2(&client);
    let saved = client.state();
    let server = &client.0.server;
    newer_head(&client, 2);
    let client = restart(&client);
    let mut damaged = original.clone();
    damaged["contentRef"]["rootId"] = json!(id(6));
    retain(&client, &[damaged]);
    server.page(2, true);
    assert!(block_on(client.queue().pull(None)).is_err());
    assert_eq!(client.state(), saved);
    assert_eq!(client.0.cursor.get(), 1);
    assert!(!client.writer().files.borrow().contains_key(PATH));
    retain(&client, &[original]);
    server.page(2, true);
    block_on(client.queue().pull(None)).unwrap();
    assert_eq!(client.0.cursor.get(), 2);
    assert_eq!(client.received(), b"their latest save");
    assert!(client.state().dirty.is_none());
    assert!(server.commits.borrow().is_empty());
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
            assert!(p.queued_block());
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
    let mut a = restart(&a);
    let trace = a.start_trace();
    page(&a, &head);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 0);
    assert_eq!(a.0.cursor.get(), 0);
    assert_eq!(a.state().base.revision, 1);
    assert!(a.state().dirty.is_none());
    assert!(a.0.server.commits.borrow().is_empty());
    assert_eq!(a.0.server.puts.get(), 0);
    use sync_trace::evidence::{
        Detail,
        legacy::{Legacy, Upgrade},
    };
    assert!(
        crate::analysis::evidence(&trace.finish()).any(|(_, e)| matches!(
            e.detail,
            Detail::Legacy(Legacy::Upgrade {
                queued: false,
                result: Upgrade::Accepted
            })
        ))
    );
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
    assert!(saved.dirty.as_ref().unwrap().queued_v2());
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
    assert_eq!(a.0.markers.borrow()[0].revision, 2);
    let a = restart(&a);
    // Only the independent create should need a preflight listing.
    a.0.server.page(2, false);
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
            .editable_v3(crate::VAULT_KEY_VERSION)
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
    assert!(p.queued_block());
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

#[test]
fn recovery_deferred_by_progress_fences_the_stored_legacy_request() {
    let a = v2_replica();
    a.edit(b"accepted");
    let head = echo(&a, 8);
    let saved = a.state();
    page(&a, &head);
    let deferred = Cell::new(false);
    let report = |progress: crate::Progress| {
        if progress.total_entries > 0 && !deferred.replace(true) {
            a.0.coordinator
                .deferred_recovery([saved.entry_id.clone()].into());
        }
        Ok(())
    };
    let mut queue = a.queue();
    queue.report = &report;
    let result = block_on(queue.push(vec![], || false)).unwrap();
    assert!(deferred.get());
    assert_eq!(result.mutations_pushed, 0);
    assert!(a.0.server.commits.borrow().is_empty());
    assert_eq!(a.state(), saved);
}

#[test]
fn recovery_while_waiting_for_the_path_lock_preserves_each_kind_of_request() {
    use futures_util::FutureExt;
    for kind in ["v2", "delete", "rename", "body"] {
        let a = if kind == "v2" {
            let a = v2_replica();
            a.edit(b"accepted");
            page(&a, &echo(&a, 8));
            a
        } else {
            let a = Client::new(&Rc::default());
            a.push(0, b"one").unwrap();
            match kind {
                "delete" => a.change(None),
                "rename" => a.change(Some(("moved.md", b"one"))),
                "body" => a.change(Some((PATH, b"changed"))),
                _ => unreachable!(),
            }
            a
        };
        let saved = a.state();
        let commits = a.0.server.commits.borrow().len();
        let puts = a.0.server.puts.get();
        let resources = Resources {
            entries: vec![saved.entry_id.clone()],
            paths: vec![PATH.into()],
        };
        let guard = block_on(a.0.coordinator.acquire(&resources));
        let queue = a.queue();
        let mut push = Box::pin(queue.push(vec![], || false));
        assert!(push.as_mut().now_or_never().is_none(), "{kind}");
        a.0.coordinator
            .deferred_recovery([saved.entry_id.clone()].into());
        drop(guard);
        let result = block_on(push).unwrap();
        assert_eq!(result.mutations_pushed, 0, "{kind}");
        assert_eq!(a.state(), saved, "{kind}");
        assert_eq!(a.0.server.commits.borrow().len(), commits, "{kind}");
        assert_eq!(a.0.server.puts.get(), puts, "{kind}");
    }
}

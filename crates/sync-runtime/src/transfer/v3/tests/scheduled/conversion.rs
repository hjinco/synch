use super::{legacy::v2_replica, stale::restart, *};
use crate::{
    history::{Entry, Version},
    test_support::faults::Point,
};
use futures_util::FutureExt;

const TO: &str = "renamed.md";

pub(super) fn head(a: &Client) -> Value {
    let base = a.state().base;
    let wire = block_on(a.cipher().encrypt_metadata(
        &sync_content::Metadata {
            path: PATH.into(),
            hash: base.hash,
        },
        &sync_content::Context {
            entry_id: &base.entry_id,
            op: Operation::Upsert,
            revision: 1,
            blob_id: base.blob_id.as_deref(),
        },
    ))
    .unwrap();
    json!({
        "entryId":base.entry_id, "updatedSeq":1, "updatedAt":1, "deleted":false,
        "revision":1, "encryptedMetadata":wire,
        "contentRef":{"rootKind":"whole","rootId":base.blob_id},
        "rootCipherBytes":sync_content::crypto::encrypted_blob_size(b"original".len())
    })
}

fn list(a: &Client) {
    a.0.server.pages.borrow_mut().push_back(json!({
        "targetCursor":1, "hasMore":false, "entries":[head(a)]
    }));
}

fn block(a: &Client, entry: Id, reason: &str) {
    let old = a.0.tables.get(&entry.to_string()).unwrap().state();
    let mut next: StateInput = old.clone().into();
    let p = next.dirty.as_mut().unwrap();
    p.status = Some(store::Status::Blocked);
    p.blocked_reason = Some(reason.into());
    next.local.as_mut().unwrap().local_size = None;
    block_on(a.blocks().persist(Some(old), next)).unwrap();
}

fn delete_after_v2(a: &Client) {
    let pending = a.state().dirty.unwrap();
    a.writer().files.borrow_mut().remove(PATH);
    assert!(
        block_on(store::run(
            &a.0.tables,
            Op::FollowV2 {
                entry: pending.entry_id,
                mutation: pending.mutation_id,
                deleted: true,
            }
        ))
        .unwrap()
    );
}

#[test]
fn cancelling_an_interrupted_v2_create_requests_a_pull_for_the_released_name() {
    let a = Client::new(&Rc::default());
    a.edit(b"never committed");
    legacy::dispatch_v2(&a);
    delete_after_v2(&a);
    let a = restart(&a);
    // The ID has no server history, even though another file may now
    // be waiting to be restored at the same path.
    a.0.server.page(0, false);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert!(result.should_pull_after_push);
    assert_eq!(result.mutations_pushed, 0);
    assert!(a.0.tables.get(&id(2).to_string()).is_none());
    assert!(a.0.server.commits.borrow().is_empty());
    assert_eq!(a.0.server.puts.get(), 0);
}

#[test]
fn an_explicit_delete_after_an_interrupted_v2_update_counts_as_a_deletion() {
    let a = v2_replica();
    a.edit(b"not committed");
    delete_after_v2(&a);
    let a = restart(&a);
    list(&a);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.files_deleted, 1);
    assert_eq!(result.files_created_or_updated, 0);
    assert!(a.state().base.deleted);
    assert!(a.state().dirty.is_none());
}

#[test]
fn restart_on_either_side_of_conversion_keeps_one_edit_and_the_original_base() {
    for stop in [Point::BeforeEntryCommit, Point::EntryStored] {
        for (path, bytes) in [
            (PATH, Some(b"edited".as_slice())),
            (TO, Some(b"original")),
            (TO, Some(b"edited")),
            (PATH, None),
            (TO, None),
        ] {
            let a = v2_replica();
            if path == TO {
                a.change(Some((TO, b"original")));
            }
            if let Some(bytes) = bytes {
                if path == PATH {
                    a.edit(bytes);
                } else {
                    a.write_at(TO, bytes);
                }
            } else {
                a.change(None);
            }
            legacy::dispatch_v2(&a);
            let old = a.state();
            list(&a);
            let queue = a.queue();
            a.0.tables.faults.pause(stop, 1);
            let mut push = Box::pin(queue.push(vec![], || false));
            assert!(push.as_mut().now_or_never().is_none());
            a.0.tables.faults.assert_paused(stop);
            let b = restart(&a);
            drop(push);
            let saved = b.state();
            let server = &b.0.server;
            assert_eq!(server.puts.get(), 0);
            assert!(server.commits.borrow().is_empty());
            assert_eq!(saved.base.revision, 1);
            assert_eq!(saved.base.path, old.base.path);
            assert_eq!(saved.base.hash, old.base.hash);
            let p = saved.dirty.as_ref().unwrap();
            assert_eq!(p.base_revision, 1);
            assert_eq!(p.base_hash, old.base.hash);
            if stop == Point::BeforeEntryCommit {
                assert_eq!(saved, old);
                list(&b);
            } else {
                assert!(saved.editable_v3(crate::VAULT_KEY_VERSION));
                assert!(p.blocked.is_none());
                assert_eq!(p.base_v3, saved.base.v3);
                assert_eq!(
                    saved.base.v3.unwrap().content_ref,
                    Some(ContentRef::WholeV2(id(5)))
                );
                assert_ne!(p.mutation_id, old.dirty.unwrap().mutation_id);
            }
            scan::scan(&b);
            let result = block_on(b.queue().push(vec![], || false)).unwrap();
            assert_eq!(result.mutations_pushed, 1);
            assert_eq!(result.files_deleted, usize::from(bytes.is_none()));
            assert_eq!(
                block_on(b.queue().push(vec![], || false))
                    .unwrap()
                    .mutations_pushed,
                0
            );
            assert_eq!(*server.commits.borrow(), [json!(id(2))]);
            assert_eq!(server.commit.borrow()["baseRevision"], 1);
            let next = b.state();
            assert!(next.dirty.is_none());
            assert_eq!(next.base.revision, 2);
            assert_eq!(next.base.deleted, bytes.is_none());
            assert_eq!(
                next.base.path.as_deref(),
                Some(if bytes.is_some() { path } else { PATH })
            );
            assert_eq!(
                next.base.hash,
                bytes.map(|b| digest(&FileDigest::of(b).sha256))
            );
            if bytes == Some(b"edited") {
                assert_eq!(server.puts.get(), 1);
                assert_eq!(server.commit.borrow()["contentRef"]["rootKind"], "block");
            } else {
                assert_eq!(server.puts.get(), 0);
                assert!(server.commit.borrow().get("transferId").is_none());
                assert_eq!(
                    next.base.v3.unwrap().content_ref,
                    bytes.map(|_| ContentRef::WholeV2(id(5)))
                );
            }
        }
    }
}

#[test]
fn missing_or_reappearing_sources_leave_the_legacy_request_intact() {
    for delete in [false, true] {
        for name in [PATH, TO] {
            let a = v2_replica();
            a.change(Some((TO, b"original")));
            if delete {
                a.change(None);
            }
            let saved = a.state();
            if name == TO && !delete {
                a.writer().files.borrow_mut().remove(TO);
            } else {
                a.write_at(name, b"saved again");
            }
            list(&a);
            assert_eq!(
                block_on(a.queue().push(vec![], || false))
                    .unwrap()
                    .mutations_pushed,
                0
            );
            assert_eq!(a.state(), saved);
            assert!(a.0.server.commits.borrow().is_empty());
        }
    }
}

#[test]
fn restaged_v2_create_discards_only_the_local_fallback_after_an_empty_id_lookup() {
    let a = Client::new(&Rc::default());
    a.edit(b"restaged");
    let old = a.state();
    let mut next: StateInput = old.clone().into();
    next.base.blob_id = Some(id(8).to_string());
    next.base.hash = Some(digest(&FileDigest::of(b"first").sha256));
    let p = next.dirty.as_mut().unwrap();
    p.base_blob_id = next.base.blob_id.clone();
    p.base_hash = next.base.hash.clone();
    block_on(a.blocks().persist(Some(old), next)).unwrap();
    let saved = a.state();
    Client::new(&a.0.server).push(0, b"occupied").unwrap();
    a.0.server.page(33, true);
    assert_eq!(
        block_on(a.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        0
    );
    assert_eq!(a.state(), saved);
    a.0.server.page(33, false);
    a.0.tables.faults.fail(Point::EntryStored, 1);
    assert!(block_on(a.queue().push(vec![], || false)).is_err());
    let b = restart(&a);
    let state = b.state();
    assert!(state.editable_v3(crate::VAULT_KEY_VERSION));
    assert_eq!(state.base.revision, 0);
    assert!(state.base.blob_id.is_none() && state.base.hash.is_none());
    assert_eq!(
        block_on(b.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
    assert_eq!(
        b.state().base.hash,
        Some(digest(&FileDigest::of(b"restaged").sha256))
    );
}

#[test]
fn deferred_pending_edits_do_not_hide_an_eligible_edit_on_the_next_page() {
    let a = Client::new(&Rc::default());
    for index in 0..101 {
        let entry = id(1000 + index);
        let path = match index {
            0 => "bad:name.md".into(),
            100 => "ready.md".into(),
            _ => format!("excluded/{index}.md"),
        };
        a.edit_at(entry, &path, b"offline");
    }
    a.0.excluded.replace(vec!["excluded/".into()]);
    a.0.server.page(0, false);
    assert_eq!(
        block_on(a.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
    assert_eq!(*a.0.server.commits.borrow(), [json!(id(1100))]);
    let rows = block_on(store::read_checked(
        &a.0.tables,
        &[Lookup::pending(None, vec![])],
    ))
    .unwrap();
    assert_eq!(rows[0].len(), 100);
}

#[test]
fn legacy_edit_survives_exclusion_and_resource_deferral_then_converts() {
    let a = v2_replica();
    a.edit(b"changed");
    a.edit_at(id(3), "other.md", b"other");
    block(&a, id(3), "incompatible_path");
    let mut other = a.0.tables.get(&id(3).to_string()).unwrap();
    let saved = a.state();
    a.0.excluded.replace(vec!["notes/".into()]);
    let queue = a.queue();
    block_on(queue.push(vec![id(3).to_string()], || false)).unwrap();
    a.0.excluded.borrow_mut().clear();
    a.0.upload_limit.set(2);
    block_on(queue.push(vec![], || false)).unwrap();
    assert_eq!(a.state(), saved);
    assert!(a.0.server.requests.borrow().is_empty());
    a.0.upload_limit.set(u64::MAX);
    a.write(b"latest");
    list(&a);
    a.0.server.reject_once.set(Some("quota_exceeded"));
    let result = block_on(queue.push(vec![], || false)).unwrap();
    assert_eq!(result.stop_reason, Some(StopReason::StorageQuotaExceeded));
    let pending = a.state().dirty.unwrap();
    assert!(pending.blocked.is_none());
    assert_eq!(
        pending.hash,
        Some(digest(&FileDigest::of(b"latest").sha256))
    );
    // Reopening a rejected commit rescans file stats without changing
    // the blocked mutation on the unrelated file.
    other.local_mtime = Some(99.);
    other.local_size = Some(5.);
    assert_eq!(a.0.tables.get(&id(3).to_string()).unwrap(), other);
}

#[test]
fn explicit_v2_restore_selection_requires_the_same_head_and_retained_whole() {
    let a = v2_replica();
    let base = head(&a);
    let server = &a.0.server;
    let entry = Entry {
        entry_id: id(2).to_string(),
        revision: 1,
    };
    let mut selection = json!({"versionId":id(40),"sourceRevision":1,"op":"upsert","reason":"auto",
        "blobId":id(5),"capturedAt":1,"encryptedMetadata":base["encryptedMetadata"]});
    let version: Version = serde_json::from_value(selection.clone()).unwrap();
    selection["contentRef"] = base["contentRef"].clone();
    selection["rootCipherBytes"] = base["rootCipherBytes"].clone();
    let history = |source: &Value| {
        server.history.replace(Some(
            json!({"entryId":id(2),"hasMore":false,"versions":[source]}),
        ))
    };
    let restore = || block_on(a.blocks().restore(PATH, &entry, &version));
    history(&selection);
    server.page(2, false);
    assert!(restore().is_err());
    let mut other = selection.clone();
    other["contentRef"]["rootId"] = json!(id(8));
    history(&other);
    list(&a);
    assert!(restore().is_err());
    assert!(server.commits.borrow().is_empty());
    history(&selection);
    list(&a);
    server.restore_source.set(Some(1));
    server.lose_ack.set(true);
    assert!(restore().is_err());
    let committed = server.commit.borrow().clone();
    assert_eq!(committed["versionId"], json!(id(40)));
    assert_eq!(committed["contentRef"], base["contentRef"]);
    assert_eq!(committed["baseRevision"], 1);
    server.history.take();
    restore().unwrap();
    assert_eq!(committed, *server.commit.borrow());
    assert_eq!(server.puts.get(), 0);
}

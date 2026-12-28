use super::*;
use crate::history::{Entry, Version};

fn tombstone() -> (Client, Entry, Version) {
    let (a, b) = changes::pair();
    let server = &b.0.server;
    b.change(None);
    block_on(b.queue().push(vec![], || false)).unwrap();
    let version = serde_json::from_value(json!({
        "versionId": id(999), "sourceRevision": 2, "op": "delete",
        "encryptedMetadata": server.commit.borrow()["encryptedMetadata"],
        "reason": "before_restore", "capturedAt": 20
    }))
    .unwrap();
    a.push(1, b"intermediate").unwrap();
    a.push(2, b"current").unwrap();
    server.history.replace(Some(json!({
        "entryId": id(2), "versions":[version], "hasMore":false
    })));
    server.restore_source.set(Some(2));
    (
        a,
        Entry {
            entry_id: id(2).to_string(),
            revision: 3,
        },
        version,
    )
}

#[test]
fn restores_tombstone_only_through_authenticated_pull() {
    let (mut a, entry, version) = tombstone();
    let trace = a.start_trace();
    let server = &a.0.server;
    let puts = server.puts.get();
    block_on(a.blocks().restore(PATH, &entry, &version)).unwrap();
    assert_eq!(server.puts.get(), puts);
    assert_eq!(server.commit.borrow()["versionId"], version.version_id);
    assert_eq!(server.commit.borrow()["op"], "delete");
    assert!(server.commit.borrow()["contentRef"].is_null());
    assert_eq!(a.state().base.revision, 3);
    assert!(a.writer().files.borrow().contains_key(PATH));
    server.page(36, true);
    block_on(a.queue().pull(None)).unwrap();
    assert_eq!(a.state().base.revision, 4);
    assert!(a.state().base.deleted);
    assert!(!a.writer().files.borrow().contains_key(PATH));
    use sync_trace::evidence::{
        Detail,
        pull::{Pull, Restore},
    };
    let steps: Vec<_> = crate::analysis::evidence(&trace.finish())
        .filter_map(|(_, e)| match e.detail {
            Detail::Pull(Pull::Restore(step)) => Some((e.submission.unwrap(), step)),
            _ => None,
        })
        .collect();
    let id = steps[0].0;
    assert_eq!(
        steps,
        [
            (id, Restore::Journaled),
            (id, Restore::Dispatch),
            (id, Restore::Accepted)
        ]
    );
}

#[test]
fn expired_restore_source_clears_intent_but_mismatched_ack_preserves_it() {
    let (a, entry, version) = tombstone();
    let server = &a.0.server;
    let pending = || {
        a.0.tables
            .get(&entry.entry_id)
            .unwrap()
            .restore_intent()
            .is_some()
    };
    server.reject_once.set(Some("not_found"));
    assert_eq!(
        block_on(a.blocks().restore(PATH, &entry, &version)).unwrap_err(),
        "not_found"
    );
    assert!(!pending());
    server.restore_source.set(Some(1));
    assert_eq!(
        block_on(a.blocks().restore(PATH, &entry, &version)).unwrap_err(),
        "Mismatched restore acknowledgement"
    );
    assert!(pending());
    assert_eq!(a.state().base.revision, 3);
    let commits = server.commits.borrow().len();
    a.0.now.update(|now| now + 86_400_000);
    server.page(36, true);
    assert!(block_on(a.blocks().restore(PATH, &entry, &version)).is_err());
    assert_eq!(server.commits.borrow().len(), commits);
    assert!(pending());
}

#[test]
fn malformed_saved_restore_never_starts_a_new_request_after_restart() {
    for saved in [Value::Null, json!({}), json!("invalid")] {
        let (a, entry, version) = tombstone();
        let commits = a.0.server.commits.borrow().len();
        let mut wire = json!(a.0.tables.get(&entry.entry_id).unwrap());
        wire["v3RestoreIntent"] = saved;
        let record = serde_json::from_value(wire).unwrap();
        let op = Op::Restore(vec![(entry.entry_id.clone(), Some(record))]);
        assert!(block_on(store::run(&a.0.tables, op)).unwrap());
        let next = stale::restart(&a);
        assert_eq!(
            block_on(next.blocks().restore(PATH, &entry, &version)).unwrap_err(),
            "Invalid saved restore request"
        );
        assert_eq!(next.0.server.commits.borrow().len(), commits);
        assert_eq!(
            next.0.tables.get(&entry.entry_id),
            a.0.tables.get(&entry.entry_id)
        );
    }
}

#[test]
fn restore_protects_an_unobserved_save() {
    let (a, entry, version) = tombstone();
    let server = &a.0.server;
    let commits = server.commits.borrow().len();
    a.write(b"changed");
    assert!(block_on(a.blocks().restore(PATH, &entry, &version)).is_err());
    assert_eq!(server.commits.borrow().len(), commits);
    assert_eq!(a.writer().files.borrow()[PATH], b"changed");
}

#[test]
fn expired_unpublished_restore_requires_a_fresh_matching_head() {
    let (a, entry, version) = tombstone();
    let server = &a.0.server;
    let head = server.commit.borrow().clone();
    server.lose_ack.set(true);
    assert!(block_on(a.blocks().restore(PATH, &entry, &version)).is_err());
    let first = server.commit.borrow()["mutationId"].clone();
    // Simulate an interruption before the server actually committed.
    server.commit.replace(head);
    a.0.now.update(|now| now + 86_400_000);
    server.page(35, true);
    block_on(a.blocks().restore(PATH, &entry, &version)).unwrap();
    assert_ne!(server.commit.borrow()["mutationId"], first);
    assert_eq!(server.commit.borrow()["baseRevision"], 3);
}

#[test]
fn restore_can_replay_a_receipt_after_the_source_leaves_history() {
    let (a, entry, version) = tombstone();
    let server = &a.0.server;
    server.lose_ack.set(true);
    assert!(block_on(a.blocks().restore(PATH, &entry, &version)).is_err());
    let first = server.commit.borrow().clone();
    server.history.take();
    block_on(a.blocks().restore(PATH, &entry, &version)).unwrap();
    assert_eq!(*server.commit.borrow(), first);
}

pub(super) fn deleted_file() -> Client {
    let server = Rc::default();
    let a = Client::new(&server);
    a.push(0, b"original").unwrap();
    delete_with_history(&a);
    server.page(34, true);
    a
}

pub(super) fn delete_with_history(a: &Client) {
    let server = &a.0.server;
    let remote = server.remote();
    server.history.replace(Some(json!({
        "entryId": id(2), "hasMore":false, "versions":[{
            "versionId":id(700), "sourceRevision":1, "op":"upsert",
            "contentRef":remote.content_ref, "rootCipherBytes":remote.root_cipher_bytes,
            "encryptedMetadata":remote.encrypted_metadata, "reason":"before_delete", "capturedAt":20
        }]
    })));
    a.change(None);
    block_on(a.queue().push(vec![], || false)).unwrap();
    server.restore_source.set(Some(1));
}

pub(super) fn restore_deleted(a: &Client) -> (crate::history::Restored, Vec<Revision>) {
    let entry = Entry {
        entry_id: id(2).to_string(),
        revision: 2,
    };
    block_on(
        a.blocks()
            .restore_deleted(vec![entry], 34, std::convert::identity),
    )
    .unwrap()
}

#[test]
fn invalid_history_cannot_authorize_a_deleted_restore_even_with_a_matching_first_version() {
    for fault in ["entry", "continuation", "limit", "size"] {
        let a = deleted_file();
        let before = a.state();
        let server = &a.0.server;
        let mut page = server.history.take().unwrap();
        match fault {
            "entry" => page["entryId"] = json!(id(3)),
            "continuation" => page["hasMore"] = json!(true),
            "limit" => page["versions"] = json!(vec![page["versions"][0].clone(); 26]),
            "size" => page["versions"][0]["rootCipherBytes"] = json!(1),
            _ => unreachable!(),
        }
        server.history.replace(Some(page));
        let (report, accepted) = restore_deleted(&a);
        assert!(accepted.is_empty(), "{fault}");
        assert_eq!(report.failures.len(), 1);
        assert_eq!(server.commits.borrow().len(), 2);
        assert_eq!(server.gets.get(), 0);
        assert_eq!(a.state(), before);
    }
}

#[test]
fn lost_batch_ack_is_resolved_only_by_the_exact_sealed_head() {
    for accepted in [true, false] {
        let a = deleted_file();
        let server = &a.0.server;
        if !accepted {
            server.page(34, true);
        }
        server.lose_ack.set(true);
        let (report, confirmed) = restore_deleted(&a);
        assert_eq!(confirmed.len(), usize::from(accepted));
        assert_eq!(report.failures.len(), usize::from(!accepted));
        assert_eq!(server.commits.borrow().len(), 3);
        assert_eq!(server.puts.get(), 1);
        assert!(a.state().base.deleted);
        assert!(
            a.0.tables
                .get(&id(2).to_string())
                .unwrap()
                .restore_intent()
                .is_some()
        );
    }
}

#[test]
fn expired_deleted_restore_never_switches_to_another_capture() {
    let a = deleted_file();
    let server = &a.0.server;
    server.page(34, true);
    server.page(34, true);
    server.lose_ack.set(true);
    assert_eq!(restore_deleted(&a).0.failures.len(), 1);
    a.0.now.update(|now| now + 86_400_000);
    server.history.borrow_mut().as_mut().unwrap()["versions"][0]["versionId"] = json!(id(701));
    assert_eq!(restore_deleted(&a).0.failures.len(), 1);
    assert_eq!(server.commits.borrow().len(), 3);
}

#[test]
fn duplicate_batch_replies_do_not_hide_other_restore_results() {
    let reply = |n| json!({"status":"accepted","mutationId":id(n),"entryId":id(n+10),"revision":3,"cursor":n});
    let batch: BatchReply =
        serde_json::from_value(json!({"results":[reply(2),reply(1),reply(2),reply(2)]})).unwrap();
    let mut replies = batch.unique_replies();
    assert!(replies.remove(&id(2).to_string()).unwrap().is_none());
    assert_eq!(
        replies
            .remove(&id(1).to_string())
            .unwrap()
            .unwrap()
            .acknowledgement(),
        Some((id(11).to_string().as_str(), 1))
    );
}

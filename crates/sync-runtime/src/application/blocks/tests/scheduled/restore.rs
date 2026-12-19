use super::*;
use crate::{
    history::{Entry, Version},
    store::Record,
};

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
    let (a, entry, version) = tombstone();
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
}

#[test]
fn expired_restore_source_clears_intent_but_mismatched_ack_preserves_it() {
    let (a, entry, version) = tombstone();
    let server = &a.0.server;
    let pending = || {
        a.0.tables
            .get(&entry.entry_id)
            .unwrap()
            .extra
            .contains_key(Record::RESTORE_INTENT)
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

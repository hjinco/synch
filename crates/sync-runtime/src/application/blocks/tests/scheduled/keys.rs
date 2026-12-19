//! Model records saved by a client that had a different key version.
//! Keep the envelope and its local projection consistent.
use super::*;
use crate::history::Version;

fn other() -> KeyVersion {
    KeyVersion::new(2).unwrap()
}

fn versions() -> [(KeyVersion, KeyVersion); 2] {
    [(other(), KeyVersion::MIN), (KeyVersion::MIN, other())]
}

fn rekey(
    a: &Client,
    revision: Revision,
    wire: &str,
    metadata: KeyVersion,
    content: KeyVersion,
) -> String {
    let cipher = a.cipher();
    let (_, mut opened) = block_on(
        cipher
            .v3(id(1), KeyVersion::MIN)
            .reopen_for_commit(revision, wire),
    )
    .unwrap();
    opened.content_key_version = Some(content);
    block_on(cipher.v3(id(1), metadata).seal_revision(revision, &opened)).unwrap()
}

fn save_pending(a: &Client, metadata: KeyVersion, content: KeyVersion) {
    let mut row = a.0.tables.get(&id(2).to_string()).unwrap();
    let info = row.pending_v3.as_mut().unwrap();
    info.metadata_key_version = metadata;
    info.content_key_version = Some(content);
    row.local_v3 = Some(info.clone());
    let revision = Revision {
        entry_id: id(2),
        revision: row.base_revision + 1,
        op: Operation::Upsert,
        content_ref: info.content_ref,
    };
    row.pending_encrypted_metadata = Some(rekey(
        a,
        revision,
        row.pending_encrypted_metadata.as_ref().unwrap(),
        metadata,
        content,
    ));
    let op = Op::Restore(vec![(row.entry_id.clone(), Some(row))]);
    assert!(block_on(store::run(&a.0.tables, op)).unwrap());
}

#[test]
fn unsupported_draft_survives_a_scan_and_a_competing_deletion() {
    for (metadata, content) in versions() {
        let (a, b) = changes::pair();
        b.edit(b"draft");
        save_pending(&b, metadata, content);
        let saved = b.state();
        b.write(b"more recent");
        scan::scan(&b);
        assert_eq!(b.state(), saved);
        a.change(None);
        block_on(a.queue().push(vec![], || false)).unwrap();
        a.0.server.page(34, true);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(b.0.cursor.get(), 33);
        assert_eq!(b.state(), saved);
        assert_eq!(b.received(), b"more recent");
    }
}

#[test]
fn incompatible_upload_waits_across_restart_while_another_note_syncs() {
    for (metadata, content) in versions() {
        let (a, b) = changes::pair();
        let server = &a.0.server;
        b.edit(b"pending");
        server.lose_put.set(true);
        assert_eq!(
            block_on(b.queue().push(vec![], || false)).err().as_deref(),
            Some("lost")
        );
        server.lose_put.set(false);
        assert!(!b.state().dirty.unwrap().queued_block);
        save_pending(&b, metadata, content);
        let resumed = stale::restart(&b);
        let saved = resumed.state();
        resumed.edit_at(id(5), "other.md", b"other");
        server.page(33, false);
        let pushed = block_on(resumed.queue().push(vec![id(2).to_string()], || false)).unwrap();
        assert_eq!(pushed.mutations_pushed, 1);
        assert_eq!(server.commit.borrow()["entryId"], json!(id(5)));
        assert_eq!(resumed.state(), saved);
        assert_eq!(resumed.received(), b"pending");
    }
}

#[test]
fn metadata_only_rename_cannot_reuse_an_unavailable_content_key() {
    let (a, b) = changes::pair();
    b.change(Some(("moved.md", b"initial")));
    save_pending(&b, KeyVersion::MIN, other());
    let mut row = b.0.tables.get(&id(2).to_string()).unwrap();
    for info in [
        &mut row.base_v3,
        &mut row.remote_v3,
        &mut row.pending_base_v3,
    ] {
        info.as_mut().unwrap().content_key_version = Some(other());
    }
    let op = Op::Restore(vec![(row.entry_id.clone(), Some(row.clone()))]);
    assert!(block_on(store::run(&b.0.tables, op)).unwrap());
    let result = block_on(b.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 0);
    assert_eq!(a.0.server.commits.borrow().len(), 1);
    assert_eq!(b.0.tables.get(&row.entry_id).unwrap(), row);
    assert_eq!(b.writer().files.borrow()["moved.md"], b"initial");
}

#[test]
fn history_with_an_unavailable_key_cannot_preview_or_restore() {
    for (metadata, content) in versions() {
        let a = restore::deleted_file();
        let server = &a.0.server;
        let before = a.state();
        let mut history = server.history.take().unwrap();
        let mut version: Version = serde_json::from_value(history["versions"][0].clone()).unwrap();
        let revision = Revision {
            entry_id: id(2),
            revision: 1,
            op: Operation::Upsert,
            content_ref: version.content_ref,
        };
        version.encrypted_metadata =
            rekey(&a, revision, &version.encrypted_metadata, metadata, content);
        history["versions"][0] = json!(version);
        server.history.replace(Some(history));
        let remote = version.retained(id(2)).unwrap();
        assert!(block_on(a.blocks().preview(remote, |_, _| Ok(()))).is_err());
        let (report, accepted) = restore::restore_deleted(&a);
        assert!(accepted.is_empty());
        assert_eq!(report.failures.len(), 1);
        assert_eq!(server.commits.borrow().len(), 2);
        assert_eq!(server.gets.get(), 0);
        assert_eq!(a.state(), before);
    }
}

#[test]
fn saved_deleted_restore_rechecks_content_key_before_replay() {
    let a = restore::deleted_file();
    let server = &a.0.server;
    // Both the acknowledgement probe and the explicit retry see the tombstone.
    server.page(34, true);
    server.page(34, true);
    server.lose_ack.set(true);
    assert_eq!(restore::restore_deleted(&a).0.failures.len(), 1);
    let mut row = a.0.tables.get(&id(2).to_string()).unwrap();
    let saved = row.extra.get_mut(store::Record::RESTORE_INTENT).unwrap();
    let mut intent: Value = serde_json::from_str(saved.as_str().unwrap()).unwrap();
    let revision = Revision {
        entry_id: id(2),
        revision: 3,
        op: Operation::Upsert,
        content_ref: serde_json::from_value(intent["contentRef"].clone()).unwrap(),
    };
    intent["wire"] = json!(rekey(
        &a,
        revision,
        intent["wire"].as_str().unwrap(),
        KeyVersion::MIN,
        other()
    ));
    *saved = intent.to_string().into();
    let op = Op::Restore(vec![(row.entry_id.clone(), Some(row.clone()))]);
    assert!(block_on(store::run(&a.0.tables, op)).unwrap());
    let (report, accepted) = restore::restore_deleted(&a);
    assert!(accepted.is_empty());
    assert_eq!(report.failures.len(), 1);
    assert_eq!(server.commits.borrow().len(), 3);
    assert_eq!(a.0.tables.get(&row.entry_id).unwrap(), row);
}

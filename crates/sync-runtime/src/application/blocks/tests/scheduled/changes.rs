use super::*;
use crate::mutation::Writer as _;
const MOVED: &str = "folder/moved.md";
impl Client {
    pub(super) fn recreate_source(&self) {
        self.write(b"new");
        let draft = block_on(self.blocks().new_draft(id(3), PATH, FileDigest::of(b"new"))).unwrap();
        block_on(self.blocks().write_block(draft)).unwrap();
    }

    pub(super) fn change(&self, destination: Option<(&str, &[u8])>) {
        self.change_entry(id(2), destination);
    }

    pub(in crate::application::blocks::tests) fn change_entry(
        &self,
        entry: Id,
        destination: Option<(&str, &[u8])>,
    ) {
        let old = self.0.tables.get(&entry.to_string()).unwrap().state();
        let previous = old.local.unwrap();
        let base = old.remote.map(Row::from).unwrap();
        let path = previous.path.as_deref().unwrap();
        self.writer().files.borrow_mut().remove(path);
        let hash;
        let edit = if let Some((to, bytes)) = destination {
            self.writer()
                .files
                .borrow_mut()
                .insert(to.into(), bytes.to_vec());
            hash = digest(&FileDigest::of(bytes).sha256);
            Edit::Upsert {
                local_path: to,
                hash: &hash,
                previous: Some(&previous),
                stat: Some(sync_vault_store::Stat {
                    mtime: 45.,
                    size: bytes.len() as f64,
                }),
            }
        } else {
            Edit::Delete
        };
        let update = block_on(
            EditIntent {
                entry_id: &old.entry_id,
                remote_path: destination.map_or(path, |x| x.0),
                base: Some(&base),
                edit,
            }
            .prepare(&Local(self), None),
        )
        .unwrap()
        .into();
        assert!(
            block_on(store::run(
                &self.0.tables,
                crate::mutation::reconcile([update])
            ))
            .unwrap()
        );
    }
}

#[test]
fn rename_then_delete_commits_only_metadata() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.push(0, b"one").unwrap();
    let root = s.commit.borrow()["contentRef"].clone();
    a.change(Some((MOVED, b"one")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(a.state().base.path.as_deref(), Some(MOVED));
    assert_eq!(s.commit.borrow()["contentRef"], root);
    assert!(!s.commit.borrow().to_string().contains(MOVED));
    assert!(s.commit.borrow().get("transferId").is_none());
    a.change(None);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(
        (result.files_deleted, result.files_created_or_updated),
        (1, 0)
    );
    assert!(s.commit.borrow()["contentRef"].is_null());
    assert!(s.commit.borrow().get("transferId").is_none());
    assert_eq!(s.puts.get(), 1);
    assert!(a.state().base.deleted);
    assert!(a.state().local.is_none());
}

#[test]
fn changed_rename_uploads_and_late_recreation_blocks_delete() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.push(0, b"one").unwrap();
    let root = s.commit.borrow()["contentRef"].clone();
    a.change(Some((MOVED, b"two")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    assert_ne!(s.commit.borrow()["contentRef"], root);
    assert_eq!(s.puts.get(), 2);
    a.change(None);
    a.writer()
        .files
        .borrow_mut()
        .insert(MOVED.into(), b"new".to_vec());
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 0);
    assert!(a.state().dirty.unwrap().queued_block());
    assert_eq!(a.state().base.revision, 2);
}

#[test]
fn metadata_retries_reuse_the_dispatched_mutation() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.push(0, b"one").unwrap();
    a.change(None);
    s.wrong_ack.set(true);
    assert!(block_on(a.queue().push(vec![], || false)).is_err());
    let first = s.commit.take();
    assert!(!a.state().dirty.unwrap().queued_block());
    s.wrong_ack.set(false);
    block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(*s.commit.borrow(), first);
}

pub(super) fn pair() -> (Client, Client) {
    let server = Rc::default();
    let a = Client::new(&server);
    let b = Client::new(&server);
    a.push(0, b"initial").unwrap();
    b.0.next.set(300);
    server.page(33, true);
    block_on(b.queue().pull(None)).unwrap();
    (a, b)
}

#[test]
fn remote_metadata_moves_are_no_clobber_and_replay_without_download() {
    let (a, b) = pair();
    let server = &a.0.server;
    a.change(Some((MOVED, b"initial")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    b.writer()
        .files
        .borrow_mut()
        .insert(MOVED.into(), b"other".to_vec());
    server.page(34, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.0.cursor.get(), 33);
    assert_eq!(b.received(), b"initial");
    assert_eq!(
        b.writer().files.borrow_mut().remove(MOVED).unwrap(),
        b"other"
    );
    b.0.writes
        .update(|w| manifest::Writes { rename: false, ..w });
    server.page(34, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.0.cursor.get(), 33);
    b.0.writes
        .update(|w| manifest::Writes { rename: true, ..w });
    server.page(34, true);
    b.0.tables
        .faults
        .fail(crate::test_support::faults::Point::BeforeEntryCommit, 2);
    assert!(block_on(b.queue().pull(None)).is_err());
    assert_eq!(b.writer().files.borrow()[MOVED], b"initial");
    assert_eq!(b.state().base.revision, 1);
    b.0.writes
        .update(|w| manifest::Writes { rename: false, ..w });
    server.page(34, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.state().base.path.as_deref(), Some(MOVED));
    a.change(None);
    block_on(a.queue().push(vec![], || false)).unwrap();
    server.page(35, true);
    block_on(b.queue().pull(None)).unwrap();
    assert!(!b.writer().files.borrow().contains_key(MOVED));
    assert!(b.state().base.deleted);
    assert_eq!(b.0.cursor.get(), 35);
    assert_eq!(server.gets.get(), 1);
}

#[test]
fn competing_edit_is_published_once_under_a_fresh_identity_after_interruption() {
    for delete in [true, false] {
        let (a, b) = pair();
        let server = &a.0.server;
        b.edit(b"my changes");
        if delete {
            a.change(None);
            block_on(a.queue().push(vec![], || false)).unwrap();
        } else {
            a.push(1, b"their changes").unwrap();
        }
        server.page(34, true);
        b.0.tables
            .faults
            .fail(crate::test_support::faults::Point::BeforeEntryCommit, 2);
        assert!(block_on(b.queue().pull(None)).is_err());
        assert_eq!(b.0.cursor.get(), 33);
        let restarted = Client::new(server);
        b.0.tables.reopen_into(&restarted.0.tables);
        restarted.writer().files.replace(b.writer().files.take());
        restarted.0.next.set(500);
        server.page(34, true);
        block_on(restarted.queue().pull(None)).unwrap();
        assert!(restarted.state().dirty.is_none());
        assert_eq!(restarted.state().base.deleted, delete);
        if !delete {
            assert_eq!(restarted.received(), b"their changes");
        }
        let copies = restarted
            .writer()
            .files
            .borrow()
            .iter()
            .filter(|(p, _)| p.contains("(conflict "))
            .map(|(_, v)| v.clone())
            .collect::<Vec<_>>();
        assert_eq!(copies, vec![b"my changes".to_vec()]);
        let result = block_on(restarted.queue().push(vec![], || false)).unwrap();
        assert_eq!(result.mutations_pushed, 1);
        assert_ne!(server.commit.borrow()["entryId"], json!(id(2)));
        assert_eq!(server.commit.borrow()["baseRevision"], 0);
        assert!(server.commit.borrow().get("transferId").is_some());
    }
}

#[test]
fn deletion_requires_an_authenticated_revision_and_unchanged_source() {
    let (a, b) = pair();
    let server = &a.0.server;
    a.change(None);
    block_on(a.queue().push(vec![], || false)).unwrap();
    server.page(34, true);
    server.pages.borrow_mut()[0]["entries"][0]["revision"] = json!(3);
    assert!(block_on(b.queue().pull(None)).is_err());
    assert_eq!(b.received(), b"initial");
    b.write(b"unrecorded");
    server.page(34, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.received(), b"unrecorded");
    assert_eq!(b.0.cursor.get(), 33);
    assert_eq!(b.state().base.revision, 1);
}

#[test]
fn an_authenticated_echo_resolves_lost_metadata_acknowledgements() {
    for rename in [true, false] {
        let (a, _) = pair();
        let server = &a.0.server;
        a.change(rename.then_some((MOVED, b"initial".as_slice())));
        server.wrong_ack.set(true);
        assert!(block_on(a.queue().push(vec![], || false)).is_err());
        assert!(a.state().dirty.is_some());
        server.page(34, true);
        block_on(a.queue().pull(None)).unwrap();
        assert!(a.state().dirty.is_none());
        assert_eq!(a.state().base.deleted, !rename);
        assert_eq!(a.state().base.revision, 2);
        assert_eq!(server.gets.get(), 1);
    }
}

#[test]
fn a_priority_create_waits_for_the_rename_that_releases_its_name() {
    for bytes in [b"initial".as_slice(), b"changed"] {
        let (_, client) = pair();
        client.change(Some((MOVED, bytes)));
        client.recreate_source();
        let key = id(3).to_string();
        let report = block_on(client.queue().push(vec![key.clone()], || false)).unwrap();
        assert_eq!(report.mutations_pushed, 1);
        assert!(report.has_more);
        assert_eq!(client.state().base.path.as_deref(), Some(MOVED));
        assert_eq!(
            client.0.server.commit.borrow()["entryId"],
            id(2).to_string()
        );
        assert!(client.0.tables.get(&key).unwrap().has_pending());
        client.0.server.page(34, false);
        let report = block_on(client.queue().push(vec![], || false)).unwrap();
        assert_eq!(report.mutations_pushed, 1);
        assert_eq!(client.0.server.commit.borrow()["entryId"], key);
        assert_eq!(client.0.server.commit.borrow()["baseRevision"], 0);
        assert_eq!(client.received(), b"new");
        assert_eq!(client.writer().files.borrow()[MOVED], bytes);
    }
}

fn round_trip(reuse: bool) -> (Client, Client) {
    let (a, b) = pair();
    b.change(Some((MOVED, b"local")));
    if reuse {
        b.recreate_source();
    }
    for name in ["temp.md", PATH] {
        a.change(Some((name, b"initial")));
        block_on(a.queue().push(vec![], || false)).unwrap();
    }
    (a, b)
}

#[test]
fn a_round_trip_journal_from_an_older_client_checks_the_completed_move() {
    for bytes in [b"local".as_slice(), b"other"] {
        let (a, b) = round_trip(false);
        // Older clients moved the edit back to the authenticated remote
        // name before recording the rebased upload.
        let previous = b.state();
        let mut journal = previous.clone();
        journal.remote = a.state().remote;
        journal.remote.as_mut().unwrap().updated_at = a.0.server.remote().updated_at;
        block_on(b.blocks().persist(Some(previous), journal.clone().into())).unwrap();
        b.writer().files.borrow_mut().remove(MOVED);
        b.write(bytes);
        let b = super::stale::restart(&b);
        a.0.server.page(35, true);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(b.received(), bytes);
        if bytes == b"local" {
            assert_eq!(b.state().base.revision, 3);
            assert_eq!(b.state().local.unwrap().path.as_deref(), Some(PATH));
            assert!(b.state().dirty.unwrap().queued_block());
        } else {
            assert_eq!(b.state(), journal);
            assert!(b.0.cursor.get() < 35);
        }
    }
}

#[test]
fn a_remote_rename_round_trip_keeps_the_edited_local_move_and_the_reused_name() {
    for reuse in [true, false] {
        let (a, b) = round_trip(reuse);
        let server = &a.0.server;
        server.page(35, true);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(b.0.cursor.get(), 35);
        assert_eq!(b.state().base.revision, 3);
        assert_eq!(b.state().base.path.as_deref(), Some(PATH));
        assert_eq!(b.state().local.unwrap().path.as_deref(), Some(MOVED));
        assert_eq!(b.writer().files.borrow()[MOVED], b"local");
        assert_eq!(b.writer().files.borrow().contains_key(PATH), reuse);
        assert_eq!(server.gets.get(), 1);
        block_on(b.queue().push(vec![id(2).to_string()], || false)).unwrap();
        assert_eq!(b.state().base.path.as_deref(), Some(MOVED));
        assert_eq!(b.state().base.revision, 4);
        assert_eq!(
            b.state().base.hash,
            Some(digest(&FileDigest::of(b"local").sha256))
        );
        if reuse {
            server.page(36, false);
            block_on(b.queue().push(vec![], || false)).unwrap();
            assert_eq!(b.received(), b"new");
            assert_eq!(server.commit.borrow()["entryId"], id(3).to_string());
        }
    }
}

#[test]
fn a_rename_cannot_publish_a_changed_destination_or_recreated_source() {
    for path in [PATH, MOVED] {
        let (a, _) = pair();
        a.change(Some((MOVED, b"initial")));
        a.writer()
            .files
            .borrow_mut()
            .insert(path.into(), b"editor".to_vec());
        let before = a.state();
        assert!(block_on(a.queue().push(vec![], || false)).is_err());
        assert_eq!(a.state(), before);
        assert_eq!(a.writer().files.borrow()[path], b"editor");
    }
}

#[test]
fn a_manifest_rename_does_not_open_another_transfer() {
    let server = Rc::default();
    let a = Client::new(&server);
    let large = vec![0; sync_content::v3::MAX_BLOCK + 1];
    a.0.upload_limit.set(12 << 20);
    a.push(0, &large).unwrap();
    let reads = a.0.snapshot_reads.get();
    let root = server.commit.borrow()["contentRef"].clone();
    assert_eq!(root["rootKind"], "manifest");
    a.change(Some((MOVED, &large)));
    block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(a.0.snapshot_reads.get() - reads, 3);
    assert_eq!(server.commit.borrow()["contentRef"], root);
    assert!(server.commit.borrow().get("transferId").is_none());
    assert_eq!(a.state().base.path.as_deref(), Some(MOVED));
}

#[test]
fn a_save_at_the_old_name_during_a_successful_rename_gets_a_new_identity() {
    for bytes in [b"initial".as_slice(), b"edited"] {
        let (_, client) = pair();
        let server = &client.0.server;
        client.change(Some((MOVED, bytes)));
        server.save_on_commit.set(Some(PATH));
        let report = block_on(client.queue().push(vec![], || false)).unwrap();
        assert_eq!(report.mutations_pushed, 1);
        assert_eq!(client.received(), b"saved");
        assert_eq!(client.writer().files.borrow()[MOVED], bytes);
        assert_eq!(client.state().base.path.as_deref(), Some(MOVED));
        assert!(report.has_more);
        let local = block_on(store::local_at(&client.0.tables, PATH))
            .unwrap()
            .unwrap();
        assert_ne!(local.entry_id, client.state().entry_id);
        server.page(34, false);
        assert_eq!(
            block_on(client.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_eq!(server.commit.borrow()["entryId"], local.entry_id);
        assert_eq!(server.commit.borrow()["baseRevision"], 0);
    }
}

#[test]
fn a_completed_rename_checks_the_old_name_after_the_journal_write() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    for recreated in [false, true] {
        let (_, client) = pair();
        client.change(Some((MOVED, b"initial")));
        let faults = &client.0.tables.faults;
        faults.pause(Point::BeforeEntryCommit, 2);
        let scans = Cell::new(0);
        let queue = client.queue();
        let mut send = Box::pin(queue.push_with_scan(
            vec![],
            || false,
            async || {
                scans.update(|n| n + 1);
                super::scan::rescan(&client).await
            },
        ));
        assert!(send.as_mut().now_or_never().is_none());
        faults.assert_paused(Point::BeforeEntryCommit);
        if recreated {
            client.write(b"new");
            super::scan::scan(&client);
            assert!(
                block_on(store::local_at(&client.0.tables, PATH))
                    .unwrap()
                    .is_none()
            );
        }
        faults.resume();
        assert_eq!(block_on(send).unwrap().mutations_pushed, 1);
        assert_eq!(scans.get(), usize::from(recreated));
        assert_eq!(
            block_on(store::local_at(&client.0.tables, PATH))
                .unwrap()
                .is_some(),
            recreated
        );
    }
}

#[test]
fn saves_during_metadata_commits_survive_receipts_and_authenticated_echoes() {
    for lost in [false, true] {
        for rename in [false, true] {
            let (a, _) = pair();
            let server = &a.0.server;
            let path = if rename { MOVED } else { PATH };
            a.change(rename.then_some((MOVED, b"initial".as_slice())));
            server.save_on_commit.set(Some(path));
            server.wrong_ack.set(lost);
            let result = block_on(a.queue().push(vec![], || false));
            if lost {
                assert!(result.is_err());
                server.wrong_ack.set(false);
                server.page(34, true);
                block_on(a.queue().pull(None)).unwrap();
            } else {
                result.unwrap();
            }
            assert_eq!(a.writer().files.borrow()[path], b"saved");
            assert_eq!(a.state().base.deleted, !rename);
            block_on(a.queue().push(vec![], || false)).unwrap();
            let commit = server.commit.borrow();
            assert_eq!(commit["entryId"] == json!(id(2)), rename);
            assert_eq!(commit["baseRevision"], if rename { 2 } else { 0 });
            let local = block_on(store::local_at(&a.0.tables, path))
                .unwrap()
                .unwrap();
            assert_eq!(local.hash, Some(digest(&FileDigest::of(b"saved").sha256)));
        }
    }
}

#[test]
fn rescan_after_an_unseen_rename_and_deletion_ignores_the_reused_name() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    let (sender, reader) = pair();
    sender.change(Some((MOVED, b"initial")));
    block_on(sender.queue().push(vec![], || false)).unwrap();
    sender.change(None);
    block_on(sender.queue().push(vec![], || false)).unwrap();
    reader.edit_at(id(666), MOVED, b"unrelated");
    sender.0.server.page(35, true);
    let queue = reader.queue();
    reader.0.tables.faults.pause(Point::EntryStored, 1);
    let mut pull = Box::pin(queue.pull(None));
    assert!(pull.as_mut().now_or_never().is_none());
    reader.0.tables.faults.assert_paused(Point::EntryStored);
    reader.write(b"editor");
    reader.0.tables.faults.resume();
    block_on(pull).unwrap();
    assert_rescanned(&reader, b"editor");
    assert_eq!(reader.writer().files.borrow()[MOVED], b"unrelated");
    // The listing coalesces the move into the unresolved deletion at 35.
    assert_eq!(reader.0.cursor.get(), 34);
}

#[test]
fn unseen_rename_before_delete_only_removes_the_installed_file() {
    let (a, b) = pair();
    a.change(Some((MOVED, b"initial")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    a.change(None);
    block_on(a.queue().push(vec![], || false)).unwrap();
    b.writer()
        .files
        .borrow_mut()
        .insert(MOVED.into(), b"unrelated".to_vec());
    super::scan::scan(&b);
    let unrelated = block_on(store::local_at(&b.0.tables, MOVED))
        .unwrap()
        .unwrap();
    let server = &a.0.server;
    b.0.tables
        .faults
        .fail(crate::test_support::faults::Point::BeforeEntryCommit, 2);
    server.page(35, true);
    assert!(block_on(b.queue().pull(None)).is_err());
    server.page(35, true);
    block_on(b.queue().pull(None)).unwrap();
    assert!(!b.writer().files.borrow().contains_key(PATH));
    assert_eq!(b.writer().files.borrow()[MOVED], b"unrelated");
    assert_eq!(
        block_on(store::local_at(&b.0.tables, MOVED)).unwrap(),
        Some(unrelated)
    );
    assert!(b.state().base.deleted);
    assert_eq!(b.state().base.path.as_deref(), Some(MOVED));
    assert_eq!(b.0.cursor.get(), 35);
}

fn assert_rescanned(client: &Client, bytes: &[u8]) {
    let state = client.state();
    assert!(state.editable_v3(crate::VAULT_KEY_VERSION));
    let pending = state.dirty.unwrap();
    assert!(pending.queued_block());
    assert_eq!(pending.op, Operation::Upsert);
    assert_eq!(pending.base_revision, 1);
    assert_eq!(
        pending.base_hash,
        Some(digest(&FileDigest::of(b"initial").sha256))
    );
    assert_eq!(pending.base_v3, state.base.v3);
    assert_eq!(pending.hash, Some(digest(&FileDigest::of(bytes).sha256)));
    assert_eq!(state.remote.unwrap().revision, 1);
}

#[test]
fn a_new_owner_between_journal_and_publication_is_untouched() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    for operation in ["replace", "rename", "delete"] {
        let (sender, reader) = pair();
        reader.writer().compare_bytes.set(true);
        if operation == "replace" {
            sender.push(1, b"remote").unwrap();
        } else {
            sender.change((operation == "rename").then_some((MOVED, b"initial")));
            block_on(sender.queue().push(vec![], || false)).unwrap();
        }
        sender.0.server.page(34, true);
        let queue = reader.queue();
        reader.0.tables.faults.pause(Point::EntryStored, 1);
        let mut pull = Box::pin(queue.pull(None));
        assert!(pull.as_mut().now_or_never().is_none());
        reader.0.tables.faults.assert_paused(Point::EntryStored);
        let key = reader.state().entry_id;
        block_on(store::run(&reader.0.tables, Op::Restore(vec![(key, None)]))).unwrap();
        reader.edit_at(id(666), PATH, b"initial");
        reader.0.tables.faults.resume();
        block_on(pull).unwrap();
        assert_eq!(reader.received(), b"initial");
        assert!(!reader.writer().files.borrow().contains_key(MOVED));
        assert_eq!(reader.0.cursor.get(), 33);
    }
}

#[test]
fn an_outgrown_rescan_leaves_the_installed_base_editable() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    let (sender, reader) = pair();
    reader.writer().compare_bytes.set(true);
    reader.0.upload_limit.set(7);
    sender.push(1, b"remote").unwrap();
    sender.0.server.page(34, true);
    let queue = reader.queue();
    reader.0.tables.faults.pause(Point::EntryStored, 1);
    let mut pull = Box::pin(queue.pull(None));
    assert!(pull.as_mut().now_or_never().is_none());
    reader.0.tables.faults.assert_paused(Point::EntryStored);
    reader.write(b"a much larger save");
    reader.0.tables.faults.resume();
    block_on(pull).unwrap();
    let state = reader.state();
    assert!(state.editable_v3(crate::VAULT_KEY_VERSION));
    assert!(state.dirty.is_none());
    assert_eq!(state.local.unwrap().local_mtime, None);
    assert_eq!(state.remote.unwrap().revision, 1);
    reader.0.upload_limit.set(u64::MAX);
    reader.edit(&reader.received());
    assert_rescanned(&reader, b"a much larger save");
}

#[test]
fn rescans_an_unreported_save_during_conditional_replacement() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    for bytes in [b"edited!".as_slice(), b"longer than the original"] {
        let (sender, reader) = pair();
        reader.writer().compare_bytes.set(true);
        sender.push(1, b"remote").unwrap();
        sender.0.server.page(34, true);
        let queue = reader.queue();
        reader.0.tables.faults.pause(Point::EntryStored, 1);
        let mut pull = Box::pin(queue.pull(None));
        assert!(pull.as_mut().now_or_never().is_none());
        reader.0.tables.faults.assert_paused(Point::EntryStored);
        reader.write(bytes);
        reader.0.tables.faults.resume();
        block_on(pull).unwrap();
        assert_eq!(reader.received(), bytes);
        assert_rescanned(&reader, bytes);
        assert_eq!(reader.0.cursor.get(), 33);
        // A push in the same drain must not submit this known-stale base.
        assert_eq!(
            block_on(queue.push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            0
        );
        assert_rescanned(&reader, bytes);
    }
}

#[test]
fn vault_writer_rechecks_edits_and_collisions_after_journaling() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    for (delete, changed) in [(true, PATH), (false, PATH), (false, MOVED)] {
        let (a, b) = pair();
        let server = &a.0.server;
        a.change((!delete).then_some((MOVED, b"initial".as_slice())));
        block_on(a.queue().push(vec![], || false)).unwrap();
        server.page(34, true);
        let queue = b.queue();
        b.0.tables.faults.pause(Point::EntryStored, 1);
        let mut pull = Box::pin(queue.pull(None));
        assert!(pull.as_mut().now_or_never().is_none());
        b.0.tables.faults.assert_paused(Point::EntryStored);
        b.writer()
            .files
            .borrow_mut()
            .insert(changed.into(), b"editor".to_vec());
        b.0.tables.faults.resume();
        block_on(pull).unwrap();
        assert_eq!(b.writer().files.borrow()[changed], b"editor");
        if changed == MOVED {
            assert_eq!(b.received(), b"initial");
            assert!(b.state().dirty.is_none());
        } else {
            assert!(!b.writer().files.borrow().contains_key(MOVED));
            assert_rescanned(&b, b"editor");
        }
        assert_eq!(b.state().base.revision, 1);
        assert_eq!(b.0.cursor.get(), 33);
        assert!(b.0.events.is_empty());
    }
}

#[test]
fn watcher_hold_covers_the_state_write_and_replay_verifies_the_destination() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    let (a, b) = pair();
    let server = &a.0.server;
    a.change(Some((MOVED, b"initial")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    server.page(34, true);
    let queue = b.queue();
    b.0.tables.faults.pause(Point::BeforeEntryCommit, 2);
    let mut pull = Box::pin(queue.pull(None));
    assert!(pull.as_mut().now_or_never().is_none());
    b.0.tables.faults.assert_paused(Point::BeforeEntryCommit);
    assert!(b.0.events.contains(PATH));
    assert!(b.0.events.contains(MOVED));
    assert!(!b.0.events.contains("unrelated.md"));
    assert_eq!(b.writer().files.borrow()[MOVED], b"initial");
    drop(pull);
    b.0.tables.faults.resume();
    assert!(b.0.events.is_empty());
    b.writer()
        .files
        .borrow_mut()
        .insert(MOVED.into(), b"changed".to_vec());
    server.page(34, true);
    block_on(queue.pull(None)).unwrap();
    assert_eq!(b.writer().files.borrow()[MOVED], b"changed");
    assert_eq!(b.state().base.revision, 1);
    assert_eq!(b.0.cursor.get(), 33);
}

#[test]
fn deferred_local_verification_keeps_the_cursor_and_installs_a_later_note() {
    let (sender, reader) = pair();
    let server = &sender.0.server;
    sender.change(Some((MOVED, b"initial")));
    block_on(sender.queue().push(vec![], || false)).unwrap();
    let mut rename = serde_json::to_value(server.remote()).unwrap();
    rename["updatedSeq"] = json!(34);
    let note = "another.md";
    sender
        .writer()
        .files
        .borrow_mut()
        .insert(note.into(), b"ok".to_vec());
    block_on(sender.blocks().push(id(3), note, 0, FileDigest::of(b"ok"))).unwrap();
    server.page(35, true);
    server.pages.borrow_mut()[0]["entries"]
        .as_array_mut()
        .unwrap()
        .insert(0, rename);
    reader.0.upload_limit.set(4);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 33);
    assert_eq!(reader.received(), b"initial");
    assert_eq!(reader.writer().files.borrow()[note], b"ok");
    assert!(!reader.writer().files.borrow().contains_key(MOVED));
}

#[test]
fn losing_create_permission_during_a_storage_probe_keeps_the_download_retryable() {
    use futures_util::FutureExt;

    let server = Rc::default();
    let sender = Client::new(&server);
    let reader = Client::new(&server);
    sender.push(0, b"first").unwrap();
    reader.0.upload_limit.set(1024);
    reader.writer().pause_create_probe.set(true);
    server.page(33, true);
    let queue = reader.queue();
    let mut pull = Box::pin(queue.pull(None));
    assert!(pull.as_mut().now_or_never().is_none());
    let writes = reader.0.writes.replace(manifest::Writes::default());
    block_on(pull).unwrap();
    assert!(!reader.writer().files.borrow().contains_key(PATH));
    assert!(reader.0.cursor.get() < 33);

    reader.0.writes.set(writes);
    server.page(33, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"first");
    assert_eq!(reader.0.cursor.get(), 33);
}

#[test]
fn missing_create_or_replace_defers_before_download_without_blocking_other_operations() {
    let server = Rc::default();
    let sender = Client::new(&server);
    let reader = Client::new(&server);
    reader.writer().compare_bytes.set(true);
    sender.push(0, b"first").unwrap();
    for (cursor, previous) in [(33, None), (34, Some(b"first".as_slice()))] {
        let replace = previous.is_some();
        reader.0.writes.set(manifest::Writes {
            create: replace,
            replace_text: !replace,
            ..Default::default()
        });
        let before = reader.0.tables.get(&id(2).to_string()).map(|r| r.state());
        let gets = server.gets.get();
        server.page(cursor, true);
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(server.gets.get(), gets);
        assert_eq!(
            reader.0.tables.get(&id(2).to_string()).map(|r| r.state()),
            before
        );
        assert_eq!(
            reader.writer().files.borrow().get(PATH).map(Vec::as_slice),
            previous
        );
        assert!(reader.0.cursor.get() < cursor);
        reader.0.writes.set(manifest::Writes {
            create: !replace,
            replace_text: replace,
            ..Default::default()
        });
        server.page(cursor, true);
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.0.cursor.get(), cursor);
        if !replace {
            sender.push(1, b"second").unwrap();
        }
    }
    assert_eq!(reader.received(), b"second");
}

#[test]
fn losing_a_manifest_sink_mid_download_keeps_the_intent_and_allows_a_later_note() {
    let server = Rc::default();
    let sender = Client::new(&server);
    let reader = Client::new(&server);
    sender.push(0, &manifests::sample()).unwrap();
    let mut first = serde_json::to_value(server.remote()).unwrap();
    first["updatedSeq"] = json!(33);
    let note = "another.md";
    sender
        .writer()
        .files
        .borrow_mut()
        .insert(note.into(), b"ok".to_vec());
    block_on(sender.blocks().push(id(3), note, 0, FileDigest::of(b"ok"))).unwrap();
    server.page(34, true);
    server.pages.borrow_mut()[0]["entries"]
        .as_array_mut()
        .unwrap()
        .insert(0, first);
    server.manifest.lose_sink.set(true);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 32);
    assert_eq!(reader.state().base.revision, 0);
    assert_eq!(reader.state().remote.unwrap().revision, 1);
    assert!(!reader.writer().files.borrow().contains_key(PATH));
    assert_eq!(reader.writer().files.borrow()[note], b"ok");
    assert_eq!(reader.budget().usage().reserved, 0.);
}

#[test]
fn losing_a_reader_in_the_admission_queue_keeps_the_edit_retryable() {
    use futures_util::FutureExt;
    let (client, _) = pair();
    client.edit(b"local update");
    let before = client.state();
    let peer = block_on(client.budget().request_bulk(SLOT)).unwrap();
    let queue = client.queue();
    let mut push = Box::pin(queue.push(vec![], || false));
    assert!(push.as_mut().now_or_never().is_none());
    client.0.reader_unavailable.set(true);
    drop(peer);
    assert_eq!(block_on(push).unwrap().mutations_pushed, 0);
    assert_eq!(client.state(), before);
    client.0.reader_unavailable.set(false);
    assert_eq!(
        block_on(queue.push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
}

#[test]
fn small_replacement_prices_the_entire_base_on_restart() {
    for (length, budget) in [(4 << 20, 48 << 20), ((8 << 20) + 1, 32 << 20)] {
        let server = Rc::default();
        let sender = Client::new(&server);
        let old = vec![b'a'; length];
        sender.push(0, &old).unwrap();
        let reader = Client::with_budget(&server, pricing::mobile(budget));
        reader.0.upload_limit.set(u32::MAX.into());
        reader.writer().compare_bytes.set(true);
        sender.0.tables.reopen_into(&reader.0.tables);
        reader.write(&old);
        reader.0.cursor.set(33);
        sender.push(1, b"x").unwrap();
        reader.budget().enable_metrics();
        let before = server.gets.get();
        server.page(34, true);
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(server.gets.get(), before + 1);
        assert_eq!(reader.received(), b"x");
        assert_eq!(reader.state().base.revision, 2);
        assert_eq!(reader.0.cursor.get(), 34);
        let metrics = reader.budget().metrics().unwrap();
        let scratch = SLOT - 4 * (sync_content::v3::MAX_BLOCK + sync_content::v3::OVERHEAD) as u64;
        let peak = scratch + 3 + 5 * length as u64;
        assert_eq!(metrics.peak_charged, peak as f64);
        assert_eq!(
            metrics.peak_exclusive_overage,
            peak.saturating_sub(budget) as f64
        );
        assert_eq!(metrics.peak_legacy_overage, 0.);
        assert_eq!(reader.budget().usage().reserved, 0.);
    }
}

#[test]
fn interrupted_small_note_reopens_even_when_a_bulk_slot_cannot_fit() {
    let server = Rc::default();
    Client::new(&server).push(0, b"note").unwrap();
    let open = || {
        let client = Client::with_budget(&server, pricing::mobile(8 << 20));
        client.0.upload_limit.set(u32::MAX.into());
        client
    };
    let first = open();
    first
        .0
        .tables
        .faults
        .fail(crate::test_support::faults::Point::BeforeEntryCommit, 2);
    server.page(33, true);
    assert!(block_on(first.queue().pull(None)).is_err());
    assert_eq!(first.received(), b"note");
    let next = open();
    first.0.tables.reopen_into(&next.0.tables);
    next.write(&first.received());
    server.page(33, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(server.gets.get(), 1);
    assert_eq!(next.0.cursor.get(), 33);
}

fn markdown_pair() -> (Client, Client, Vec<u8>) {
    markdown_edits(b"a\nb\nc\n", b"mine\nb\nc\n")
}

pub(super) fn markdown_edits(original: &[u8], local: &[u8]) -> (Client, Client, Vec<u8>) {
    let (sender, first, body) = markdown_base(original);
    first.edit(local);
    (sender, first, body)
}

pub(super) fn markdown_base(original: &[u8]) -> (Client, Client, Vec<u8>) {
    let server = Rc::<Server>::default();
    let sender = Client::new(&server);
    sender.push(0, original).unwrap();
    let base = server.remote();
    let body = server.body.borrow().clone();
    server.history.replace(Some(json!({
        "entryId":id(2),"hasMore":false,"versions":[{
            "versionId":"v1","op":"upsert","reason":"auto","sourceRevision":1,
            "contentRef":base.content_ref, "rootCipherBytes":base.root_cipher_bytes,
            "encryptedMetadata":base.encrypted_metadata,"capturedAt":910
        }]
    })));
    let first = Client::new(&server);
    first.writer().compare_bytes.set(true);
    first.0.next.set(300);
    server.page(33, true);
    block_on(first.queue().pull(None)).unwrap();
    (sender, first, body)
}

#[test]
fn a_clean_merge_takes_precedence_over_either_conflict_policy() {
    for prefer in [false, true] {
        for overlap in [false, true] {
            let (sender, peer, body) = markdown_pair();
            let server = &sender.0.server;
            let incoming = if overlap {
                b"theirs\nb\nc\n"
            } else {
                b"a\nb\ntheirs\n"
            };
            sender.push(1, incoming).unwrap();
            peer.0.prefer_remote.set(prefer);
            server.retained.replace(Some(body));
            server.page(34, true);
            block_on(peer.queue().pull(None)).unwrap();
            assert_eq!(peer.0.cursor.get(), 34);
            assert_eq!(peer.state().base.revision, 2);
            assert_eq!(peer.state().dirty.is_some(), !overlap);
            let files = peer.writer().files.borrow();
            if overlap {
                assert_eq!(files[PATH], incoming);
                assert_eq!(files.values().any(|b| b == b"mine\nb\nc\n"), !prefer);
            } else {
                assert_eq!(files[PATH], b"mine\nb\ntheirs\n");
            }
            assert_eq!(files.len(), if overlap && !prefer { 2 } else { 1 });
        }
    }
}

fn assert_held(peer: &Client, before: &StateRow) {
    assert_eq!(peer.0.cursor.get(), 33);
    assert_eq!(&peer.state(), before);
    assert_eq!(
        block_on(peer.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        0
    );
    assert_eq!(&peer.state(), before);
}

#[test]
fn unavailable_writer_or_merge_capacity_is_not_a_conflict() {
    for prefer in [false, true] {
        for large in [false, true] {
            let (base, local, remote) = if large {
                (
                    "a\n".repeat(2_500),
                    "b\n".repeat(2_500),
                    format!("{}theirs\n", "a\n".repeat(2_499)),
                )
            } else {
                (
                    "a\nsame\nc\n".to_string(),
                    "mine\nsame\nc\n".to_string(),
                    "a\nsame\ntheirs\n".to_string(),
                )
            };
            let (sender, peer, body) = markdown_edits(base.as_bytes(), local.as_bytes());
            let server = &sender.0.server;
            peer.0.prefer_remote.set(prefer);
            let before = peer.state();
            sender.push(1, remote.as_bytes()).unwrap();
            if !large {
                peer.0.writes.update(|w| manifest::Writes {
                    replace_text: false,
                    ..w
                });
            }
            server.retained.replace(Some(body.clone()));
            server.page(34, true);
            block_on(peer.queue().pull(None)).unwrap();
            assert_eq!(peer.received(), local.as_bytes());
            assert_eq!(peer.writer().files.borrow().len(), 1);
            assert_held(&peer, &before);
            if !large {
                peer.0.writes.update(|w| manifest::Writes {
                    replace_text: true,
                    ..w
                });
                server.retained.replace(Some(body));
                server.page(34, true);
                block_on(peer.queue().pull(None)).unwrap();
                assert_eq!(peer.received(), b"mine\nsame\ntheirs\n");
                assert!(peer.0.markers.borrow().is_empty());
                assert_eq!(
                    block_on(peer.queue().push(vec![], || false))
                        .unwrap()
                        .mutations_pushed,
                    1
                );
            }
        }
    }
}

#[test]
fn a_second_save_outgrowing_the_rescan_cannot_dispatch_a_stale_edit() {
    let (sender, peer) = pair();
    peer.edit(b"mine");
    peer.write(b"edit");
    peer.0.upload_limit.set(4);
    peer.0.grow_after_stat.set(true);
    sender.push(1, b"new").unwrap();
    sender.0.server.page(34, true);
    block_on(peer.queue().pull(None)).unwrap();
    assert_eq!(peer.received(), b"an even longer save");
    let state = peer.state();
    assert!(state.dirty.is_some());
    assert_eq!(state.base.revision, 1);
    assert_eq!(peer.0.markers.borrow().len(), 1);
    assert_held(&peer, &state);
}

#[test]
fn failed_conflict_reads_keep_the_original_edit_under_either_policy() {
    for prefer in [false, true] {
        let (sender, peer) = pair();
        let server = &sender.0.server;
        peer.edit(b"mine");
        peer.0.prefer_remote.set(prefer);
        let before = peer.state();
        sender.push(1, b"theirs").unwrap();
        let original = server.body.borrow().clone();
        for local in [false, true] {
            server.page(34, true);
            if local {
                peer.0.fail_read.set(true);
            } else {
                *server.body.borrow_mut().last_mut().unwrap() ^= 1;
            }
            assert!(block_on(peer.queue().pull(None)).is_err());
            assert_eq!(peer.state(), before);
            assert_eq!(peer.0.cursor.get(), 33);
            assert_eq!(peer.received(), b"mine");
            assert_eq!(peer.writer().files.borrow().len(), 1);
            server.body.replace(original.clone());
        }
        server.page(34, true);
        block_on(peer.queue().pull(None)).unwrap();
        assert_eq!(peer.received(), b"theirs");
        assert_eq!(
            peer.writer().files.borrow().len(),
            if prefer { 1 } else { 2 }
        );
    }
}

#[test]
fn prefer_remote_applies_a_verified_deletion_without_uploading_a_copy() {
    let (sender, peer) = pair();
    peer.edit(b"mine");
    peer.0.prefer_remote.set(true);
    sender.change(None);
    block_on(sender.queue().push(vec![], || false)).unwrap();
    sender.0.server.page(34, true);
    block_on(peer.queue().pull(None)).unwrap();
    assert!(peer.state().base.deleted);
    assert!(peer.state().dirty.is_none());
    assert!(peer.writer().files.borrow().is_empty());
    assert_eq!(peer.0.cursor.get(), 34);
    assert_eq!(
        block_on(peer.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        0
    );
}

#[test]
fn interrupted_merge_of_a_dispatched_edit_can_be_rescanned_and_rebased() {
    use crate::test_support::faults::Point;
    let (sender, first, body) = markdown_pair();
    let server = &sender.0.server;
    let edit = first.state();
    let mut dispatched = edit.clone();
    dispatched.dirty.as_mut().unwrap().mutation_id = id(800).to_string();
    block_on(first.blocks().persist(Some(edit), dispatched.into())).unwrap();
    assert!(!first.state().dirty.unwrap().queued_block());
    sender.push(1, b"a\nb\ntheirs\n").unwrap();
    server.retained.replace(Some(body.clone()));
    server.page(34, true);
    first.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
    assert!(block_on(first.queue().pull(None)).is_err());
    assert_eq!(first.received(), b"mine\nb\ntheirs\n");
    assert!(first.state().editable_v3(crate::VAULT_KEY_VERSION));
    assert_eq!(first.state().base.revision, 1);
    assert_eq!(first.0.cursor.get(), 33);
    let next = Client::new(server);
    next.writer().compare_bytes.set(true);
    next.0.next.set(500);
    first.0.tables.reopen_into(&next.0.tables);
    next.edit(&first.received());
    server.retained.replace(Some(body));
    server.page(34, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(next.received(), b"mine\nb\ntheirs\n");
    assert_eq!(next.state().base.revision, 2);
    assert!(next.state().dirty.unwrap().queued_block());
    assert_eq!(next.0.cursor.get(), 34);
}

#[test]
fn newer_revision_can_fill_a_vacancy_after_interrupted_conflict_resolution() {
    use crate::test_support::faults::Point;
    for delete in [false, true] {
        let (sender, first) = pair();
        let server = &sender.0.server;
        if delete {
            first.change(None);
        } else {
            first.edit(b"mine");
        }
        sender.push(1, b"first").unwrap();
        server.page(34, true);
        first
            .0
            .tables
            .faults
            .fail(Point::EntryStored, if delete { 1 } else { 2 });
        assert!(block_on(first.queue().pull(None)).is_err());
        assert!(first.state().local.is_none());
        assert!(!first.writer().files.borrow().contains_key(PATH));
        let next = Client::new(server);
        first.0.tables.reopen_into(&next.0.tables);
        next.writer().files.replace(first.writer().files.take());
        sender.push(2, b"latest").unwrap();
        server.page(35, true);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.received(), b"latest");
        assert_eq!(next.0.cursor.get(), 35);
        assert_eq!(
            next.writer().files.borrow().values().any(|v| v == b"mine"),
            !delete
        );
    }
}

#[test]
fn conflicts_stay_in_place_if_the_incoming_copy_cannot_fit() {
    for prefer in [false, true] {
        let server = Rc::default();
        let sender = Client::new(&server);
        sender.push(0, b"base").unwrap();
        let reader = Client::with_budget(&server, pricing::mobile(48 << 20));
        reader.0.upload_limit.set(4096);
        server.page(33, true);
        block_on(reader.queue().pull(None)).unwrap();
        reader.edit(b"edit");
        reader.0.prefer_remote.set(prefer);
        let before = reader.state();
        sender.push(1, &manifests::sample()).unwrap();
        server.page(34, true);
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.received(), b"edit");
        assert_eq!(reader.writer().files.borrow().len(), 1);
        assert_held(&reader, &before);
    }
}

#[test]
fn a_whole_restore_verifies_before_resolving_an_edit_or_deletion_after_restart() {
    for delete in [false, true] {
        let server = Rc::default();
        let sender = Client::new(&server);
        sender.push(0, b"base").unwrap();
        let reader = Client::new(&server);
        server.page(33, true);
        block_on(reader.queue().pull(None)).unwrap();
        if delete {
            reader.change(None);
        } else {
            reader.edit(b"edit");
        }
        let before = reader.state();
        let files = reader.writer().files.borrow().clone();
        let root = id(7);
        let rev = Revision {
            entry_id: id(2),
            op: Operation::Upsert,
            revision: 2,
            content_ref: Some(ContentRef::WholeV2(root)),
        };
        let plain = b"new remote".to_vec();
        let sealed = block_on(reader.cipher().encrypt_blob(&plain, &root.to_string())).unwrap();
        let file = FileDigest::of(&plain);
        let encrypted = block_on(Local(&reader).seal_draft(
            rev,
            &Metadata {
                path: PATH.into(),
                content_key_version: Some(KeyVersion::MIN),
                length: Some(file.length),
                sha256: Some(file.sha256),
            },
        ))
        .unwrap();
        let page = json!({"targetCursor":34,"hasMore":false,"entries":[{
            "entryId":id(2),"updatedSeq":34,"updatedAt":8,"deleted":false,"revision":2,"encryptedMetadata":encrypted,
            "contentRef":{"rootId":root,"rootKind":"whole"},"rootCipherBytes":sealed.len()
        }]});
        server.pages.borrow_mut().push_back(page.clone());
        server.body.replace(sealed.clone());
        *server.body.borrow_mut().last_mut().unwrap() ^= 1;
        assert!(block_on(reader.queue().pull(None)).is_err());
        assert_eq!(reader.state(), before);
        assert_eq!(*reader.writer().files.borrow(), files);
        assert_eq!(reader.0.cursor.get(), 33);
        assert_eq!(server.gets.get(), 2);

        let next = Client::new(&server);
        reader.0.tables.reopen_into(&next.0.tables);
        next.writer().files.replace(reader.writer().files.take());
        next.0.next.set(500);
        server.body.replace(sealed);
        server.pages.borrow_mut().push_back(page);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.received(), plain);
        assert_eq!(next.0.cursor.get(), 34);
        assert_eq!(next.state().base.revision, 2);
        assert_eq!(
            next.writer().files.borrow().values().any(|v| v == b"edit"),
            !delete
        );
    }
}

#[test]
fn isolated_pull_does_not_merge_or_move_a_late_local_edit() {
    let (writer, reader) = pair();
    writer.push(1, b"remote").unwrap();
    writer.0.server.page(34, true);
    let mut queue = reader.queue();
    queue.read_only = true;
    reader.edit(b"local");
    let before = reader.state();
    assert_eq!(
        block_on(queue.pull(None)).unwrap_err(),
        crate::application::runtime::PENDING_CHANGES
    );
    assert_eq!(reader.0.cursor.get(), 33);
    assert_eq!(reader.state(), before);
    assert_eq!(reader.received(), b"local");
    assert_eq!(reader.writer().files.borrow().len(), 1);
}

#[test]
fn isolated_install_cannot_acknowledge_an_upload_that_appeared_after_planning() {
    let server = Rc::default();
    let reader = Client::new(&server);
    server.wrong_ack.set(true);
    assert!(reader.push(0, b"pending").is_err());
    let before = reader.state();
    assert!(before.dirty.is_some());
    let remote = server.remote();
    let blocks = reader.blocks();
    let target = block_on(blocks.authenticate(&remote)).unwrap();
    assert_eq!(
        block_on(blocks.install_authenticated(
            &remote,
            target,
            true,
            download::InstallBase::Lookup
        ))
        .unwrap_err(),
        crate::application::runtime::PENDING_CHANGES
    );
    assert_eq!(reader.state(), before);
    server.page(33, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert!(reader.state().dirty.is_none());
    assert_eq!(reader.0.cursor.get(), 33);
}

#[test]
fn replacing_a_queued_delete_transfers_the_name_atomically_across_restarts() {
    use crate::test_support::faults::Point;
    for point in [Point::BeforeEntryCommit, Point::EntryStored] {
        let (_, client) = pair();
        client.change(Some((MOVED, b"initial")));
        client.recreate_source();
        client.change(None);
        let draft = id(3).to_string();
        let original = client.state();
        let other = client.0.tables.get(&draft).unwrap();
        let commits = client.0.server.commits.borrow().len();
        client.0.tables.faults.fail(point, 1);
        assert!(block_on(client.queue().push(vec![draft.clone()], || false)).is_err());
        assert_eq!(client.0.server.commits.borrow().len(), commits);
        let next = super::stale::restart(&client);
        if matches!(point, Point::BeforeEntryCommit) {
            assert_eq!(next.state(), original);
            assert_eq!(next.0.tables.get(&draft).unwrap(), other);
        } else {
            assert!(next.0.tables.get(&draft).is_none());
            assert_eq!(next.state().dirty.unwrap().op, Operation::Upsert);
        }
        next.write(b"latest");
        scan::scan(&next);
        for _ in 0..2 {
            let result = block_on(next.queue().push(vec![], || false)).unwrap();
            if result.mutations_pushed == 1 {
                break;
            }
            assert!(result.has_more);
        }
        assert!(next.0.tables.get(&draft).is_none());
        assert_eq!(next.0.server.commits.borrow().len(), commits + 1);
        assert_eq!(next.state().base.revision, 2);
        assert!(!next.state().base.deleted);
        assert_eq!(
            next.state().base.hash,
            Some(digest(&FileDigest::of(b"latest").sha256))
        );
    }
}

#[test]
fn losing_the_replacement_before_a_delete_dispatch_never_uploads_old_bytes() {
    let (_, client) = pair();
    client.change(Some((MOVED, b"initial")));
    client.recreate_source();
    client.change(None);
    client.writer().files.borrow_mut().remove(PATH);
    let commits = client.0.server.commits.borrow().len();
    let first = block_on(client.queue().push(vec![id(2).to_string()], || false)).unwrap();
    if first.mutations_pushed == 0 {
        assert!(first.has_more);
        block_on(client.queue().push(vec![], || false)).unwrap();
    }
    assert!(client.state().base.deleted);
    assert_eq!(client.0.server.commits.borrow().len(), commits + 1);
    assert!(client.0.tables.get(&id(3).to_string()).is_none());
}

#[test]
fn an_unreadable_replacement_cannot_repeatedly_reschedule_its_delete() {
    let (_, client) = pair();
    client.change(Some((MOVED, b"initial")));
    client.recreate_source();
    client.change(None);
    client.writer().files.borrow_mut().remove(PATH);
    // This device can no longer read the draft. A large, untracked
    // file may be a rename, so a successful scan can leave it pending.
    client.0.upload_limit.set(1);
    let deletion = client.state();
    let draft = client.0.tables.get(&id(3).to_string());
    let scans = Cell::new(0);
    let result = block_on(client.queue().push_with_scan(
        vec![],
        || false,
        async || {
            scans.set(scans.get() + 1);
            Ok(())
        },
    ))
    .unwrap();
    assert_eq!(result.mutations_pushed, 0);
    assert!(!result.has_more);
    assert_eq!(scans.get(), 0);
    assert_eq!(client.state(), deletion);
    assert_eq!(client.0.tables.get(&id(3).to_string()), draft);
}

#[test]
fn a_cancelled_metadata_dispatch_rescans_an_edit_missed_by_the_watcher() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    for (saved, cancel) in [
        (b"a longer save while renaming".as_slice(), false),
        (b"a longer save while renaming", true),
        (b"changed", false),
    ] {
        let (_, client) = pair();
        client.change(Some((MOVED, b"initial")));
        let before = client.0.server.commits.borrow().len();
        let faults = &client.0.tables.faults;
        faults.pause(Point::EntryStored, 1);
        let queue = client.queue();
        let scans = Cell::new(0);
        let scan = async || {
            assert_eq!(client.budget().usage().reserved, 0.);
            scans.update(|n| n + 1);
            super::scan::rescan(&client).await
        };
        let mut attempt = Box::pin(queue.push_with_scan(vec![], || false, &scan));
        assert!(attempt.as_mut().now_or_never().is_none());
        faults.assert_paused(Point::EntryStored);
        client.write_at(MOVED, saved);
        // A concurrent scan cannot alter the already dispatched mutation.
        super::scan::scan(&client);
        assert!(!client.state().dirty.unwrap().queued_block());
        faults.resume();
        if cancel {
            faults.pause(Point::EntryStored, 1);
            assert!(attempt.as_mut().now_or_never().is_none());
            faults.assert_paused(Point::EntryStored);
            drop(attempt);
            faults.resume();
        } else if saved.len() > b"initial".len() {
            let deferred = block_on(attempt).unwrap();
            assert_eq!(deferred.mutations_pushed, 0);
            assert!(deferred.has_more);
        } else {
            assert_eq!(
                block_on(attempt).err().as_deref(),
                Some("Local metadata edit changed")
            );
        }
        assert!(client.state().dirty.unwrap().queued_block());
        assert_eq!(client.0.server.commits.borrow().len(), before);
        let result = block_on(queue.push_with_scan(vec![], || false, &scan));
        assert_eq!(scans.get(), 1);
        assert_eq!(result.unwrap().mutations_pushed, 1);
        assert_eq!(client.state().base.path.as_deref(), Some(MOVED));
        assert_eq!(
            client.state().base.hash,
            Some(digest(&FileDigest::of(saved).sha256))
        );
        assert!(client.state().dirty.is_none());
        assert_eq!(client.writer().files.borrow()[MOVED], saved);
        assert_eq!(
            block_on(queue.push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            0
        );
        assert_eq!(client.0.server.commits.borrow().len(), before + 1);
    }
}

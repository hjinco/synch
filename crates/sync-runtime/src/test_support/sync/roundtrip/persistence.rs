//! Reconstruct a device from committed data. Copy into independent buffers
//! before dropping the old operation so its cleanup cannot alter the image.
use super::*;
use crate::recovery::host::Stored;
use serde::{Serialize, de::DeserializeOwned};

fn reload<T: Serialize + DeserializeOwned>(value: &T) -> T {
    serde_json::from_slice(&serde_json::to_vec(value).unwrap()).unwrap()
}

impl Device {
    pub(super) fn faults(&self) -> &crate::test_support::faults::Faults {
        &self.disk().tables.faults
    }

    fn reopen(&self) -> Device {
        let old = self.disk();
        let identity = old.identity.as_ref().unwrap();
        let fresh = Device::with_key(identity.name, &self.remote, self.limit, *self.key);
        let disk = fresh.disk();
        let new_identity = disk.identity.as_ref().unwrap();
        new_identity
            .rules
            .replace(Rc::new(identity.rules.borrow().reopen()));
        new_identity.modified.set(identity.modified.get());
        // Keep the deterministic UUID source unique across boots.
        disk.next.set(old.next.get());
        disk.atomic_create.set(old.atomic_create.get());
        disk.writer.conditional.set(old.writer.conditional.get());
        disk.cannot_compare.set(old.cannot_compare.get());
        old.spellings.reopen_into(&disk.spellings);
        disk.writer.files.replace(old.writer.files.borrow().clone());
        disk.writer.dirs.replace(old.writer.dirs.borrow().clone());
        disk.staged_copy.replace(old.staged_copy.borrow().clone());
        old.tables.reopen_into(&disk.tables);
        disk.cached.replace(old.cached.borrow().clone());
        for (id, journal) in old.journals.borrow().iter() {
            disk.journals.borrow_mut().insert(
                id.clone(),
                Stored {
                    intent: reload(&journal.intent),
                    source: journal.source.clone(),
                    target: journal.target.clone(),
                },
            );
        }
        fresh.vault.cursor.set(self.cursor());
        fresh
            .vault
            .selection
            .markers
            .replace(reload(&*self.vault.selection.markers.borrow()));
        fresh
            .vault
            .policy
            .prefer_remote
            .set(self.vault.policy.prefer_remote.get());
        fresh
    }

    pub(super) fn crash_and_reopen(&mut self) {
        *self = self.reopen();
    }

    pub(super) fn crash_at<T: std::fmt::Debug>(
        &mut self,
        point: Point,
        nth: usize,
        work: impl AsyncFnOnce(&Device) -> Result<T>,
    ) {
        self.faults().pause(point, nth);
        let fresh = {
            let mut task = std::pin::pin!(work(self));
            if let Some(done) = task.as_mut().now_or_never() {
                panic!("expected interruption at {point:?} #{nth}, got {done:?}");
            }
            self.faults().assert_paused(point);
            self.reopen()
        };
        *self = fresh;
    }
}

#[test]
fn download_recovers_at_each_durable_boundary() {
    use Point::*;
    for point in [
        JournalSaved,
        FileWritten,
        BeforeEntryCommit,
        EntryStored,
        JournalRemoved,
        BeforeCheckpoint,
        CheckpointSaved,
    ] {
        crate::test_support::run_ready(async {
            let (a, mut b) = pair();
            a.publish(PATH, "original").await;
            let id = a.entry_id(PATH).await;
            b.crash_at(point, 1, async |d| d.pull(PullMode::Scheduled).await);
            assert_eq!(b.cursor(), u64::from(point == CheckpointSaved), "{point:?}");
            assert_eq!(
                b.disk().journals.borrow().contains_key(&id),
                matches!(
                    point,
                    JournalSaved | FileWritten | BeforeEntryCommit | EntryStored
                )
            );
            assert_eq!(b.disk().text(PATH).is_some(), point != JournalSaved);
            assert_eq!(
                b.disk().tables.get(&id).is_some(),
                !matches!(point, JournalSaved | FileWritten | BeforeEntryCommit)
            );
            convergence::converge([&a, &b], &[(PATH.into(), "original".into())].into()).await;
            assert!(b.copies().is_empty());
            assert_eq!(a.remote.cursor.get(), 1);
        });
    }
}

#[test]
fn recovery_can_itself_crash_and_preserves_a_later_offline_edit() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        a.publish(PATH, "remote").await;
        b.disk().fail.truncate_write.set(Some(3));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        b.crash_and_reopen();
        b.crash_at(Point::FileWritten, 1, async |d| d.recover().await);
        assert_eq!(b.disk().text(PATH).as_deref(), Some("remote"));
        b.touch();
        b.disk().put(PATH, "editor save");
        b.crash_and_reopen();
        b.recover().await.unwrap();
        b.recover().await.unwrap();
        let versions = || {
            let mut files = b.copies();
            files.push(b.disk().text(PATH).unwrap());
            files.sort();
            files
        };
        assert_eq!(versions(), ["editor save", "rem"]);
        assert!(b.disk().journals.borrow().is_empty());
        assert!(b.engine.sync_once(&b, |_| Ok(())).await.unwrap().complete);
        a.sync().await.unwrap();
        assert_eq!(versions(), ["editor save", "rem", "remote"]);
        assert_eq!(a.disk().text(PATH), b.disk().text(PATH));
    });
}

#[test]
fn lost_commit_reply_survives_cold_retry_without_a_duplicate_revision() {
    crate::test_support::run_ready(async {
        let (mut a, b) = pair();
        a.edit(PATH, "body").await;
        a.crash_at(Point::ServerCommitted, 1, async |d| {
            d.push().await.map(drop)
        });
        assert_eq!(a.cursor(), 0);
        assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
        assert_eq!(a.remote.cursor.get(), 1);
        a.push().await.unwrap();
        assert_eq!(a.remote.commit_order.borrow().len(), 2);
        assert_eq!(a.remote.receipts.borrow().len(), 1);
        convergence::converge([&a, &b], &[(PATH.into(), "body".into())].into()).await;
        assert_eq!(a.remote.cursor.get(), 1);
    });
}

// V2 has separate server and local receipt boundaries. Its conflict
// copies stay on the authoring device across later pages and reopens.
#[test]
fn v2_conflicts_survive_both_sides_of_a_batch_receipt() {
    use Point::*;
    for send in [ServerCommitted, PushStored] {
        for receive in [JournalSaved, FileWritten, BeforeCheckpoint] {
            crate::test_support::run_ready(async {
                let [mut a, mut b, c] = convergence::three();
                a.publish(PATH, "base").await;
                for d in [&b, &c] {
                    d.pull(PullMode::Scheduled).await.unwrap();
                }
                let mut expected = std::collections::BTreeMap::new();
                let mut copies = std::collections::BTreeMap::new();
                for (shared, local) in [("first", "edit 1"), ("second", "edit 2")] {
                    a.edit(PATH, shared).await;
                    a.edit("other.md", shared).await;
                    b.edit(PATH, local).await;
                    a.crash_at(send, 1, async |d| d.push().await.map(drop));
                    a.push().await.unwrap();
                    b.crash_at(receive, 1, async |d| d.pull(PullMode::Scheduled).await);
                    expected.insert(PATH.into(), shared.into());
                    expected.insert("other.md".into(), shared.into());
                    convergence::converge([&b, &a, &c], &expected).await;
                    // Only the new copy's name is generated. Earlier edits must
                    // remain under their original names after another crash.
                    let files = b.disk().writer.files.borrow();
                    let name = files
                        .keys()
                        .find(|path| {
                            crate::rules::conflict_original(path).as_deref() == Some(PATH)
                                && !copies.contains_key(*path)
                        })
                        .expect("missing new V2 conflict copy");
                    copies.insert(name.clone(), local.as_bytes());
                    assert_eq!(files.len(), expected.len() + copies.len());
                    for (path, bytes) in &copies {
                        assert_eq!(files[path].as_slice(), *bytes, "{path}");
                    }
                    assert!(a.copies().is_empty() && c.copies().is_empty());
                }
            });
        }
    }
}

#[test]
fn second_checkpoint_failure_resumes_from_the_first_committed_page() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        a.remote.page_limit.set(Some(1));
        a.publish("a.md", "a").await;
        a.publish("b.md", "b").await;
        b.faults().fail(Point::BeforeCheckpoint, 2);
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "injected failure at BeforeCheckpoint"
        );
        b.crash_and_reopen();
        assert_eq!(b.cursor(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.trace.requests.borrow()[0]["sinceCursor"], 1);
        convergence::converge(
            [&a, &b],
            &[("a.md".into(), "a".into()), ("b.md".into(), "b".into())].into(),
        )
        .await;
    });
}

#[test]
fn edit_while_checkpoint_is_paused_survives_reopen() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        a.publish(PATH, "remote").await;
        b.faults().pause(Point::BeforeCheckpoint, 1);
        {
            let mut task = std::pin::pin!(b.pull(PullMode::Scheduled));
            assert!(task.as_mut().now_or_never().is_none());
            b.faults().assert_paused(Point::BeforeCheckpoint);
            b.touch();
            b.disk().put(PATH, "later");
            b.faults().resume();
            task.await.unwrap();
        }
        b.crash_and_reopen();
        assert!(b.engine.sync_once(&b, |_| Ok(())).await.unwrap().complete);
        convergence::converge([&b, &a], &[(PATH.into(), "later".into())].into()).await;
    });
}

#[test]
fn corrupted_reopened_ciphertext_cannot_replace_a_partial_file_or_advance_the_cursor() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        a.publish(PATH, "remote").await;
        let id = a.entry_id(PATH).await;
        b.disk().fail.truncate_write.set(Some(3));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        let flip_tag = |d: &Device| {
            let mut journals = d.disk().journals.borrow_mut();
            let bytes = journals.get_mut(&id).unwrap().target.as_mut().unwrap();
            *bytes.last_mut().unwrap() ^= 1;
        };
        flip_tag(&b);
        b.crash_and_reopen();
        let error = b.recover().await.unwrap_err();
        assert!(error.contains("Decryption failed"), "{error}");
        assert_eq!(b.disk().text(PATH).as_deref(), Some("rem"));
        assert!(b.copies().is_empty());
        assert!(b.disk().tables.get(&id).is_none());
        assert_eq!(b.cursor(), 0);
        flip_tag(&b);
        b.crash_and_reopen();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("remote"));
        assert_eq!(b.copies(), ["rem"]);
        assert_eq!(b.cursor(), 1);
    });
}

#[test]
fn retry_after_another_writer_supersedes_a_lost_ack_replays_receipt() {
    crate::test_support::run_ready(async {
        let (mut a, b) = pair();
        a.edit(PATH, "first").await;
        a.crash_at(Point::ServerCommitted, 1, async |d| {
            d.push().await.map(drop)
        });
        b.pull(PullMode::Scheduled).await.unwrap();
        b.publish(PATH, "second").await;
        let retry = a.push().await.unwrap();
        assert!(retry.stale_mutations.is_empty());
        assert_eq!(a.cursor(), 1);
        convergence::converge([&a, &b], &[(PATH.into(), "second".into())].into()).await;
        assert_eq!(a.remote.cursor.get(), 2);
    });
}

#[test]
fn retry_after_another_writer_supersedes_a_lost_ack_is_stale_after_receipt_expiry() {
    crate::test_support::run_ready(async {
        let (mut a, b) = pair();
        a.edit(PATH, "first").await;
        a.crash_at(Point::ServerCommitted, 1, async |d| {
            d.push().await.map(drop)
        });
        b.pull(PullMode::Scheduled).await.unwrap();
        b.publish(PATH, "second").await;
        a.remote.receipts.borrow_mut().clear();
        let retry = a.push().await.unwrap();
        assert_eq!(retry.stale_mutations.len(), 1);
        assert_eq!(a.cursor(), 0);
        convergence::converge([&a, &b], &[(PATH.into(), "second".into())].into()).await;
        assert_eq!(a.remote.cursor.get(), 2);
    });
}

#[test]
fn reopened_selection_keeps_deferred_files_until_the_user_includes_them() {
    use selection::DeviceRules;
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        let path = "notes.pdf";
        b.select(DeviceRules::WithoutPdf);
        a.publish(path, "remote").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        b.crash_and_reopen();
        b.sync().await.unwrap();
        assert_eq!(b.cursor(), 1);
        assert_eq!(b.vault.selection.markers.borrow().len(), 1);
        assert!(b.disk().text(path).is_none());
        b.select(DeviceRules::RegularFiles);
        b.crash_and_reopen();
        convergence::converge([&b, &a], &[(path.into(), "remote".into())].into()).await;
        assert!(b.vault.selection.markers.borrow().is_empty());
    });
}

#[test]
fn interrupted_remote_rename_preserves_the_bytes_at_the_released_path() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        let old = "old.md";
        let new = "new.md";
        a.publish(old, "original").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        a.rename(old, new).await;
        a.publish(new, "updated").await;
        b.crash_at(Point::JournalSaved, 1, async |d| {
            d.pull(PullMode::Scheduled).await
        });
        assert_eq!(b.disk().text(new).as_deref(), Some("original"));
        assert!(b.disk().text(old).is_none());
        convergence::converge([&b, &a], &[(new.into(), "updated".into())].into()).await;
        assert_eq!(b.copies(), ["original"]);
    });
}

#[test]
fn reopening_after_a_remote_move_or_delete_does_not_resurrect_the_old_path() {
    for point in [Point::FileMoved, Point::FileRemoved] {
        crate::test_support::run_ready(async {
            let (a, mut b) = pair();
            a.publish(PATH, "original").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            let mut expected = std::collections::BTreeMap::new();
            if point == Point::FileMoved {
                a.rename(PATH, "moved.bin").await;
                expected.insert("moved.bin".into(), "original".into());
            } else {
                a.remove(PATH).await;
            }
            a.push().await.unwrap();
            b.crash_at(point, 1, async |d| d.pull(PullMode::Scheduled).await);
            assert_eq!(b.cursor(), 1);
            assert!(b.disk().text(PATH).is_none());
            assert!(b.engine.sync_once(&b, |_| Ok(())).await.unwrap().complete);
            convergence::converge([&b, &a], &expected).await;
            assert_eq!(a.remote.cursor.get(), 2, "{point:?}");
        });
    }
}

#[test]
fn reopening_keeps_durable_files_but_resets_simulated_faults_edits_and_logs() {
    let (mut device, _) = pair();
    let disk = device.disk();
    disk.write("note.md".into(), b"saved".to_vec()).unwrap();
    disk.staged_copy.replace(Some("copy".into()));
    disk.fail.write.set(Some("note.md"));
    disk.edits.save_on_start.replace(Some("unsaved".into()));
    disk.gates.journal_read.close();
    assert_eq!(disk.trace.writes.borrow().len(), 1);

    device.crash_and_reopen();
    let disk = device.disk();
    assert_eq!(disk.text("note.md").as_deref(), Some("saved"));
    assert_eq!(disk.staged_copy.borrow().as_deref(), Some("copy"));
    assert!(disk.trace.writes.borrow().is_empty());
    assert!(disk.edits.save_on_start.borrow().is_none());
    assert!(disk.gates.journal_read.wait().now_or_never().is_some());
    disk.write("note.md".into(), b"new".to_vec()).unwrap();
    assert_eq!(disk.text("note.md").as_deref(), Some("new"));
}

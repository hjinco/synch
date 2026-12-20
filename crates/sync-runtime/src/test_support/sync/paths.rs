use super::*;

const CONFIG: &str = ".obsidian/graph.json";
const SHARED: &str = "shared.md";
const COPY: &str = "shared.sync-conflict-20260102-030405.md";

#[test]
fn only_the_latest_config_owner_is_downloaded_and_a_loser_tombstone_keeps_the_winner() {
    let v = Vault::write_files(
        vec![
            page(2, false, vec![at("a", CONFIG, 1, 1), at("b", CONFIG, 2, 1)]),
            page(3, false, vec![deleted("a", CONFIG, 3, 2)]),
            page(4, false, vec![deleted("b", CONFIG, 4, 2)]),
        ],
        &[("a", "old"), ("b", "winner")],
    );
    v.pull().unwrap();
    assert_eq!(*v.trace.downloads.borrow(), ["b"]);
    assert!(v.disk.state("a")["remote"]["path"].is_null());
    assert_eq!(v.disk.state("a")["remote"]["revision"], 1);
    assert_eq!(v.disk.text(CONFIG).as_deref(), Some("winner"));
    v.pull().unwrap();
    assert_eq!(v.disk.state("a")["remote"]["deleted"], true);
    assert_eq!(v.disk.state("b")["local"]["path"], CONFIG);
    assert_eq!(v.disk.text(CONFIG).as_deref(), Some("winner"));
    assert_eq!(v.pull().unwrap().cursor, 4);
    assert!(v.disk.text(CONFIG).is_none());
    assert_eq!(v.disk.state("b")["remote"]["deleted"], true);
    assert!(v.disk.trace.conflicts.borrow().is_empty());
}

#[test]
fn live_config_wins_over_another_entries_tombstone_in_the_same_window() {
    let v = Vault::write_files(
        vec![page(
            2,
            false,
            vec![at("a", CONFIG, 1, 1), deleted("b", CONFIG, 2, 2)],
        )],
        &[("a", "live")],
    );
    v.pull().unwrap();
    assert_eq!(v.disk.text(CONFIG).as_deref(), Some("live"));
    assert_eq!(v.disk.state("b")["remote"]["deleted"], true);
    assert_eq!(v.disk.state("a")["local"]["path"], CONFIG);
    assert!(v.disk.trace.conflicts.borrow().is_empty());
}

#[test]
fn superseding_a_path_keeps_only_the_edits_required_by_policy() {
    for (path, edit, prefer, copies) in [
        (".obsidian/old.json", false, false, 0),
        (".obsidian/old.json", true, false, 0),
        ("work.md", true, false, 1),
        ("work.md", true, true, 0),
    ] {
        let v = Vault::write_files(
            vec![page(
                3,
                false,
                vec![at("a", CONFIG, 2, 2), at("b", CONFIG, 3, 1)],
            )],
            &[("a", "superseded"), ("b", "winner")],
        );
        v.policy.prefer_remote.set(prefer);
        v.disk.seed("a", path, 1, Some("base"));
        if edit {
            v.disk.edit("a", path, "offline", 1);
        }
        assert_eq!(v.pull().unwrap().cursor, 3);
        assert_eq!(*v.trace.downloads.borrow(), ["b"]);
        assert!(v.disk.text(path).is_none());
        assert_eq!(v.disk.text(CONFIG).as_deref(), Some("winner"));
        assert_eq!(v.disk.writer.files.borrow().len(), 1 + copies);
        if copies == 1 {
            assert_eq!(
                v.disk
                    .text("work.sync-conflict-20260102-030405.md")
                    .as_deref(),
                Some("offline")
            );
        }
        let old = v.disk.state("a");
        assert_eq!(old["remote"]["revision"], 2);
        assert!(old["remote"]["path"].is_null() && old["dirty"].is_null());
    }
}

#[test]
fn malformed_superseded_entry_aborts_before_the_winner_is_installed() {
    let bad = State {
        blob_id: None,
        ..at("a", CONFIG, 1, 1)
    };
    let v = Vault::write_files(
        vec![page(2, false, vec![bad, at("b", CONFIG, 2, 1)])],
        &[("b", "winner")],
    );
    assert!(v.pull().err().unwrap().contains("missing a blob"));
    assert_eq!(v.cursor.get(), 0);
    assert!(v.disk.writer.files.borrow().is_empty());
    assert!(v.disk.state("a").is_null() && v.disk.state("b").is_null());
}

#[test]
fn pending_content_uses_live_bytes_and_respects_the_conflict_policy() {
    for (path, queued, live, prefer, copies) in [
        (CONFIG, "local", "local", false, 0),
        (SHARED, "remote", "remote", false, 0),
        (SHARED, "remote", "newer", false, 1),
        (SHARED, "local", "local", false, 1),
        (SHARED, "local", "local", true, 0),
    ] {
        let v = Vault::write_files(
            vec![page(3, false, vec![at("a", path, 3, 3)])],
            &[("a", "remote")],
        );
        v.policy.prefer_remote.set(prefer);
        v.disk.seed("a", path, 2, Some("base"));
        v.disk.edit("a", path, queued, 2);
        v.disk.put(path, live);
        assert_eq!(v.pull().unwrap().cursor, 3);
        assert_eq!(v.disk.text(path).as_deref(), Some("remote"));
        assert_eq!(v.disk.writer.files.borrow().len(), 1 + copies);
        if copies == 1 {
            assert_eq!(v.disk.text(COPY).as_deref(), Some(live));
        }
        let row = v.disk.state("a");
        assert!(row["dirty"].is_null());
        assert_eq!(row["remote"]["revision"], 3);
        assert_eq!(row["remote"]["blobId"], "a");
        assert_eq!(row["remote"]["hash"], disk::hash(b"remote"));
        if path == SHARED && live != "remote" {
            let events = v.disk.trace.conflicts.borrow();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].entry_id, "a");
            assert_eq!(events[0].reason, "local_pending_mutation");
            assert_eq!(events[0].original_path, SHARED);
            assert_eq!(
                events[0].conflict_path.as_deref(),
                (!prefer).then_some(COPY)
            );
        } else {
            assert!(v.disk.trace.conflicts.borrow().is_empty());
        }
        if live == "remote" {
            assert!(
                v.trace.plans.borrow()[0]
                    .writes
                    .iter()
                    .any(|w| matches!(w, Write::Verify { .. }))
            );
        }
    }
}

#[test]
fn binary_conflicts_preserve_exact_bytes_under_the_selected_policy() {
    let path = "image.png";
    let local = "\0\x01\x09\x03";
    let remote = [0, 8, 0xff, 3];
    for prefer in [false, true] {
        let mut v = Vault::write_files(vec![page(3, false, vec![at("a", path, 3, 3)])], &[]);
        v.disk.blobs.insert("a".into(), remote.to_vec());
        v.policy.prefer_remote.set(prefer);
        v.disk.seed("a", path, 2, Some("\0\x01\x02\x03"));
        v.disk.edit("a", path, local, 2);
        assert_eq!(v.pull().unwrap().cursor, 3);
        let events = v.disk.trace.conflicts.borrow();
        assert_eq!(events.len(), 1);
        let event = &events[0];
        assert_eq!(event.entry_id, "a");
        assert_eq!(event.original_path, path);
        assert_eq!(event.reason, "local_pending_mutation");
        let copy = "image.sync-conflict-20260102-030405.png";
        assert_eq!(event.conflict_path.as_deref(), (!prefer).then_some(copy));
        assert_eq!(v.disk.text(copy).as_deref(), (!prefer).then_some(local));
        assert_eq!(v.disk.writer.files.borrow()[path], remote);
        let row = v.disk.state("a");
        assert!(row["dirty"].is_null());
        assert_eq!(row["remote"]["revision"], 3);
        assert_eq!(row["remote"]["blobId"], "a");
        assert_eq!(row["remote"]["hash"], disk::hash(&remote));
    }
}

#[test]
fn adoption_transfers_identity_and_preserves_distinct_local_bytes() {
    for local in ["same", "different"] {
        let v = Vault::write_files(
            vec![page(1, false, vec![at("a", SHARED, 1, 1)])],
            &[("a", "same")],
        );
        v.disk.edit("draft", SHARED, local, 0);
        assert_eq!(v.pull().unwrap().cursor, 1);
        let row = v.disk.state("a");
        assert_eq!(row["remote"]["revision"], 1);
        assert_eq!(row["remote"]["hash"], disk::hash(b"same"));
        assert!(row["dirty"].is_null());
        assert_eq!(
            v.disk.trace.conflicts.borrow().len(),
            usize::from(local != "same")
        );
        assert!(v.disk.state("draft").is_null());
        assert!(v.mutations().now_or_never().unwrap().unwrap().is_empty());
        assert_eq!(v.disk.state("a")["local"]["path"], SHARED);
        assert_eq!(v.disk.text(SHARED).as_deref(), Some("same"));
        assert_eq!(
            v.disk.text(COPY).as_deref(),
            (local != "same").then_some(local)
        );
        assert_eq!(
            v.trace.downloads.borrow().len(),
            usize::from(local != "same")
        );
    }
}

#[test]
fn remote_collisions_skip_hidden_names_reserved_in_the_same_window() {
    let mut v = Vault::write_files(
        vec![page(
            3,
            false,
            vec![
                at("a", SHARED, 1, 1),
                at("b", SHARED, 2, 1),
                at("c", SHARED, 3, 1),
            ],
        )],
        &[("a", "first"), ("b", "second"), ("c", "third")],
    );
    let excluded = COPY.replace(".md", "-2.md");
    let available = COPY.replace(".md", "-3.md");
    v.disk.hidden.insert(excluded.clone());
    v.pull().unwrap();
    assert_eq!(v.disk.text(SHARED).as_deref(), Some("first"));
    assert_eq!(v.disk.text(COPY).as_deref(), Some("second"));
    assert!(v.disk.text(&excluded).is_none());
    assert_eq!(v.disk.text(&available).as_deref(), Some("third"));
    assert_eq!(v.disk.state("b")["local"]["path"], COPY);
    assert_eq!(v.disk.state("c")["local"]["path"], available);
}

#[test]
fn duplicate_remote_paths_keep_the_adopted_file_and_a_separate_remote_copy() {
    let v = Vault::write_files(
        vec![page(
            2,
            false,
            vec![at("a", SHARED, 1, 1), at("b", SHARED, 2, 1)],
        )],
        &[("a", "same"), ("b", "same")],
    );
    v.disk.edit("draft", SHARED, "same", 0);
    v.pull().unwrap();
    assert!(v.disk.state("draft").is_null());
    assert_eq!(v.disk.writer.files.borrow().len(), 2);
    assert_eq!(v.disk.text(SHARED).as_deref(), Some("same"));
    assert_eq!(v.disk.text(COPY).as_deref(), Some("same"));
    assert_eq!(v.disk.state("b")["local"]["path"], COPY);
    let conflicts = v.disk.trace.conflicts.borrow();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0].reason, "remote_path_collision");
}

#[test]
fn rejected_rename_does_not_free_its_local_path_for_the_next_entry() {
    for paged in [false, true] {
        let a = at("a", "bad:name.md", 2, 2);
        let b = at("b", "a.md", 3, 2);
        let pages = if paged {
            vec![page(3, true, vec![a]), page(3, false, vec![b])]
        } else {
            vec![page(3, false, vec![a, b])]
        };
        let mut v = Vault::write_files(pages, &[("a", "A"), ("b", "B")]);
        if paged {
            v.options = options();
        }
        v.selection.denied.insert("bad:name.md".into());
        v.disk.seed("a", "a.md", 1, Some("A"));
        v.disk.seed("b", "b.md", 1, Some("B"));
        assert_eq!(v.pull().unwrap().cursor, 3);
        assert_eq!(v.disk.text("a.md").as_deref(), Some("A"));
        assert!(v.disk.text("bad:name.md").is_none());
        assert_eq!(v.disk.state("a")["remote"]["path"], "bad:name.md");
        assert_eq!(v.disk.state("a")["local"]["path"], "a.md");
        assert_eq!(*v.trace.downloads.borrow(), ["b"]);
        assert_eq!(
            v.disk.text("a.sync-conflict-20260102-030405.md").as_deref(),
            Some("B")
        );
    }
}

#[test]
fn an_old_tombstone_preserves_unsynced_work_and_unrelated_files() {
    let v = Vault::write_files(
        vec![page(
            11,
            false,
            vec![deleted("a", SHARED, 10, 2), at("b", "catchup.md", 11, 1)],
        )],
        &[("b", "catchup")],
    );
    v.disk.seed("a", SHARED, 1, Some("base"));
    v.disk.edit("a", SHARED, "offline", 1);
    v.disk.put("orphan.md", "untracked");
    assert_eq!(v.pull().unwrap().cursor, 11);
    assert!(v.disk.text(SHARED).is_none());
    assert_eq!(v.disk.text(COPY).as_deref(), Some("offline"));
    assert_eq!(v.disk.text("orphan.md").as_deref(), Some("untracked"));
    assert_eq!(v.disk.text("catchup.md").as_deref(), Some("catchup"));
    assert_eq!(v.disk.state("b")["remote"]["revision"], 1);
    assert_eq!(v.disk.trace.conflicts.borrow().len(), 1);
    assert_eq!(v.disk.state("a")["remote"]["revision"], 2);
    assert_eq!(v.disk.state("a")["remote"]["path"], SHARED);
    let row = v.disk.state("a");
    assert!(row["dirty"].is_null());
    assert_eq!(row["remote"]["deleted"], true);
}

#[test]
fn deleting_the_previous_config_owner_preserves_the_new_owners_pending_edit() {
    let v = Vault::write_files(
        vec![
            page(2, false, vec![at("b", CONFIG, 2, 1)]),
            page(3, false, vec![deleted("a", CONFIG, 3, 2)]),
        ],
        &[("b", "winner")],
    );
    v.disk.seed("a", CONFIG, 1, Some("old"));
    v.pull().unwrap();
    assert!(v.disk.state("a")["remote"]["path"].is_null());
    assert_eq!(v.disk.text(CONFIG).as_deref(), Some("winner"));
    v.disk.edit("b", CONFIG, "edited", 1);
    let before = v.disk.state("b");
    assert_eq!(v.pull().unwrap().cursor, 3);
    assert_eq!(v.disk.state("b"), before);
    assert_eq!(v.disk.text(CONFIG).as_deref(), Some("edited"));
    assert_eq!(v.disk.state("a")["remote"]["deleted"], true);
    assert!(v.disk.trace.conflicts.borrow().is_empty());
}

#[test]
fn disabled_config_records_every_revision_without_touching_local_bytes() {
    for count in [1, 4] {
        let blobs = [("a", "A"), ("b", "B"), ("c", "C"), ("d", "D")];
        let entries = blobs
            .iter()
            .take(count)
            .enumerate()
            .map(|(i, (id, _))| at(id, CONFIG, i as u64 + 1, 1))
            .collect();
        let mut v = Vault::write_files(vec![page(count as u64, false, entries)], &blobs);
        v.selection.denied.insert(CONFIG.into());
        v.disk.put(CONFIG, "local");
        assert_eq!(v.pull().unwrap().cursor, count as u64);
        assert_eq!(v.disk.text(CONFIG).as_deref(), Some("local"));
        assert!(v.trace.downloads.borrow().is_empty());
        for (id, _) in &blobs[..count] {
            let row = v.disk.state(id);
            assert_eq!(row["remote"]["revision"], 1);
            assert_eq!(row["remote"]["path"], json!((*id == "a").then_some(CONFIG)));
            assert!(row["local"].is_null());
        }
    }
}

#[test]
fn tombstones_remove_tracked_files_even_when_live_writes_are_denied() {
    let path = "Notes/a:b.md";
    let mut v = Vault::write_files(vec![page(2, false, vec![deleted("a", path, 2, 2)])], &[]);
    v.selection.denied.insert(path.into());
    v.disk.seed("a", path, 1, Some("legacy"));
    assert_eq!(v.pull().unwrap().cursor, 2);
    assert!(v.disk.text(path).is_none());
    assert_eq!(v.disk.state("a")["remote"]["deleted"], true);
}

#[test]
fn a_path_swap_installs_both_owners_in_one_group() {
    let v = Vault::write_files(
        vec![page(
            3,
            false,
            vec![
                State {
                    blob_id: Some("new-a".into()),
                    ..at("a", "b.md", 2, 2)
                },
                State {
                    blob_id: Some("new-b".into()),
                    ..at("b", "a.md", 3, 2)
                },
            ],
        )],
        &[("new-a", "new a"), ("new-b", "new b")],
    );
    v.disk.seed("a", "a.md", 1, Some("old a"));
    v.disk.seed("b", "b.md", 1, Some("old b"));
    assert_eq!(v.pull().unwrap().cursor, 3);
    assert_eq!(v.trace.plans.borrow().len(), 1);
    assert_eq!(v.trace.plans.borrow()[0].suppress, ["a.md", "b.md"]);
    for (id, path, body) in [("a", "b.md", "new a"), ("b", "a.md", "new b")] {
        assert_eq!(v.disk.text(path).as_deref(), Some(body));
        let row = v.disk.state(id);
        assert_eq!(row["local"]["path"], path);
        assert_eq!(row["remote"]["path"], path);
        assert_eq!(row["remote"]["revision"], 2);
        assert_eq!(row["remote"]["blobId"], format!("new-{id}"));
        assert!(row["dirty"].is_null());
    }
    assert!(v.disk.trace.conflicts.borrow().is_empty());
    assert!(v.disk.gate.is_empty());
}

#[test]
fn rename_moves_the_file_and_a_later_tombstone_removes_the_new_path() {
    let v = Vault::write_files(
        vec![
            page(2, false, vec![at("a", "new.md", 2, 2)]),
            page(3, false, vec![deleted("a", "new.md", 3, 3)]),
        ],
        &[("a", "same")],
    );
    v.disk.seed("a", "old.md", 1, Some("same"));
    v.pull().unwrap();
    assert_eq!(
        *v.disk.trace.moves.borrow(),
        [("old.md".into(), "new.md".into())]
    );
    assert_eq!(v.disk.text("new.md").as_deref(), Some("same"));
    assert_eq!(v.disk.state("a")["local"]["path"], "new.md");
    assert_eq!(v.pull().unwrap().cursor, 3);
    assert!(v.disk.writer.files.borrow().is_empty());
    assert_eq!(v.disk.state("a")["remote"]["deleted"], true);
}

#[test]
fn tombstone_at_a_different_remote_path_removes_the_tracked_local_file() {
    let v = Vault::write_files(
        vec![page(3, false, vec![deleted("a", "new.md", 3, 3)])],
        &[],
    );
    v.disk.seed("a", "old.md", 1, Some("old"));
    assert_eq!(v.pull().unwrap().cursor, 3);
    assert!(v.disk.writer.files.borrow().is_empty());
    assert!(v.trace.downloads.borrow().is_empty());
    let row = v.disk.state("a");
    assert_eq!(row["remote"]["deleted"], true);
    assert_eq!(row["remote"]["path"], "new.md");
    assert_eq!(row["remote"]["revision"], 3);
}

#[test]
fn replanning_during_download_preserves_new_edits_to_both_groups() {
    let v = Vault::write_files(
        vec![page(
            3,
            false,
            vec![at("b", "b.md", 2, 2), at("a", SHARED, 3, 2)],
        )],
        &[("a", "remote A"), ("b", "remote B")],
    );
    v.disk.seed("a", SHARED, 1, Some("base"));
    v.gates.download_entry.pause("a");
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.disk.text("b.md").as_deref(), Some("remote B"));
    v.disk.edit("b", "b.md", "later B", 2);
    let before = v.disk.state("b");
    v.disk.edit("a", SHARED, "later A", 1);
    v.gates.download_entry.resume();
    assert_eq!(run.now_or_never().unwrap().unwrap().cursor, 3);
    v.drained();
    assert_eq!(*v.trace.downloads.borrow(), ["b", "a", "a"]);
    assert_eq!(v.disk.state("b"), before);
    assert_eq!(v.disk.text("b.md").as_deref(), Some("later B"));
    assert_eq!(v.disk.text(SHARED).as_deref(), Some("remote A"));
    assert_eq!(v.disk.text(COPY).as_deref(), Some("later A"));
}

#[test]
fn an_already_acknowledged_revision_keeps_local_stats_without_another_write() {
    let v = Vault::write_files(
        vec![page(8, false, vec![at("a", SHARED, 8, 3)])],
        &[("a", "uploaded")],
    );
    v.disk.seed("a", SHARED, 3, Some("uploaded"));
    let result = v.pull().unwrap();
    assert_eq!(result.cursor, 8);
    assert_eq!(result.totals.files_written, 0);
    assert!(v.trace.downloads.borrow().is_empty());
    let row = v.disk.state("a");
    assert_eq!(row["remote"]["revision"], 3);
    assert_eq!(row["local"]["path"], SHARED);
    assert_eq!(row["local"]["localMtime"], 123);
    assert_eq!(row["local"]["localSize"], 8);
    assert_eq!(v.disk.text(SHARED).as_deref(), Some("uploaded"));
}

#[test]
fn rolled_back_owner_keeps_its_path_and_pending_edit_in_either_order() {
    for owner_first in [true, false] {
        for paged in [false, true] {
            let (first, second) = if owner_first {
                (at("a", SHARED, 6, 3), at("b", SHARED, 7, 1))
            } else {
                (at("b", SHARED, 6, 1), at("a", SHARED, 7, 3))
            };
            let pages = if paged {
                vec![page(7, true, vec![first]), page(7, false, vec![second])]
            } else {
                vec![page(7, false, vec![first, second])]
            };
            let mut v = Vault::write_files(pages, &[("a", "stale"), ("b", "incoming")]);
            v.options.window_size = 1;
            v.disk.seed("a", SHARED, 5, Some("base"));
            v.disk.edit("a", SHARED, "unpublished", 5);
            let before = v.disk.state("a");

            let result = v.pull();
            assert_eq!(v.disk.text(SHARED).as_deref(), Some("unpublished"));
            assert_eq!(result.unwrap().cursor, 7);
            assert_eq!(v.disk.state("a"), before);
            assert_eq!(*v.trace.rollbacks.borrow(), [json!(["a", SHARED, 5, 3])]);
            assert_eq!(v.disk.text(COPY).as_deref(), Some("incoming"));
            assert_eq!(v.disk.state("b")["local"]["path"], COPY);
            assert_eq!(v.disk.trace.conflicts.borrow().len(), 1);
        }
    }
}

#[test]
fn diverted_remote_keeps_the_pending_owner_under_both_policies() {
    for prefer_remote in [false, true] {
        let v = Vault::write_files(
            vec![page(2, false, vec![at("b", SHARED, 2, 1)])],
            &[("b", "remote")],
        );
        v.policy.prefer_remote.set(prefer_remote);
        v.disk.seed("a", SHARED, 1, Some("base"));
        v.disk.edit("a", SHARED, "local", 1);
        let before = v.disk.state("a");
        assert_eq!(v.pull().unwrap().cursor, 2);
        assert_eq!(v.disk.state("a"), before);
        assert_eq!(v.disk.text(SHARED).as_deref(), Some("local"));
        assert_eq!(v.disk.text(COPY).as_deref(), Some("remote"));
        let events = v.disk.trace.conflicts.borrow();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].entry_id, "b");
        assert_eq!(events[0].reason, "remote_path_collision");
        assert_eq!(events[0].original_path, SHARED);
        assert_eq!(events[0].conflict_path.as_deref(), Some(COPY));
    }
}

#[test]
fn local_and_remote_copies_reserve_distinct_names_in_both_write_modes() {
    for atomic_writes in [false, true] {
        let mut v = Vault::write_files(
            vec![page(
                2,
                false,
                vec![at("a", SHARED, 1, 1), at("b", SHARED, 2, 1)],
            )],
            &[("a", "first"), ("b", "second")],
        );
        v.options.atomic_writes = atomic_writes;
        v.disk.edit("draft", SHARED, "local", 0);
        assert_eq!(v.pull().unwrap().cursor, 2);
        let local = COPY.replace(".md", "-2.md");
        assert_eq!(v.disk.text(SHARED).as_deref(), Some("first"));
        assert_eq!(v.disk.text(COPY).as_deref(), Some("second"));
        assert_eq!(v.disk.text(&local).as_deref(), Some("local"));
        assert!(v.disk.state("draft").is_null());
        assert!(v.mutations().now_or_never().unwrap().unwrap().is_empty());
        let events = v.disk.trace.conflicts.borrow();
        assert_eq!(events.len(), 2);
        for (id, reason, path) in [
            ("draft", "local_pending_mutation", local.as_str()),
            ("b", "remote_path_collision", COPY),
        ] {
            assert!(events.iter().any(|e| e.entry_id == id
                && e.reason == reason
                && e.original_path == SHARED
                && e.conflict_path.as_deref() == Some(path)));
        }
    }
}

#[test]
fn adoption_preserves_an_unrecorded_edit_even_when_the_recorded_hash_matches() {
    let v = Vault::write_files(
        vec![page(2, false, vec![at("a", SHARED, 2, 1)])],
        &[("a", "recorded")],
    );
    v.disk.edit("draft", SHARED, "recorded", 0);
    v.disk.put(SHARED, "modified");
    assert_eq!(v.pull().unwrap().cursor, 2);
    assert!(v.disk.state("draft").is_null());
    assert_eq!(v.disk.text(SHARED).as_deref(), Some("recorded"));
    assert_eq!(v.disk.text(COPY).as_deref(), Some("modified"));
}

#[test]
fn initial_download_checks_managed_path_rules_once_per_file() {
    let v = Vault::write_files(
        vec![page(
            2,
            false,
            vec![at("a", "a.md", 1, 1), at("b", "b.md", 2, 1)],
        )],
        &[("a", "first"), ("b", "second")],
    );
    assert_eq!(v.pull().unwrap().cursor, 2);
    assert_eq!(v.disk.text("a.md").as_deref(), Some("first"));
    assert_eq!(v.disk.text("b.md").as_deref(), Some("second"));
    assert_eq!(v.policy.managed_reads.get(), 2);
}

#[test]
fn first_download_preserves_a_file_created_while_waiting_for_bytes() {
    let v = Vault::write_files(
        vec![page(1, false, vec![at("note", SHARED, 1, 1)])],
        &[("note", "remote")],
    );
    v.gates.download_entry.pause("note");
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.trace.downloads.borrow(), ["note"]);
    v.disk.put(SHARED, "created");
    v.gates.download_entry.resume();
    assert_eq!(run.now_or_never().unwrap().unwrap().cursor, 1);
    v.drained();
    assert_eq!(v.disk.text(SHARED).as_deref(), Some("remote"));
    assert_eq!(v.disk.text(COPY).as_deref(), Some("created"));
}

#[test]
fn including_a_deferred_file_checks_the_disk_again_after_selection() {
    for (recorded, current) in [
        (None, Some("new")),
        (Some("remote"), None),
        (Some("mine"), Some("mine")),
    ] {
        let remote = at("a", SHARED, 1, 1);
        let mut v = Vault::write_files(
            vec![
                page(1, false, vec![remote.clone()]),
                page(1, false, vec![]),
                page(1, false, vec![remote]),
            ],
            &[("a", "remote")],
        );
        v.selection.excluded.insert(SHARED.into());
        v.pull().unwrap();
        assert_eq!(v.selection.markers.borrow().len(), 1);
        assert!(v.trace.downloads.borrow().is_empty());
        v.selection.excluded.clear();
        if let Some(body) = recorded {
            v.disk.edit("draft", SHARED, body, 0);
        }
        if let Some(body) = current {
            v.disk.put(SHARED, body);
        } else {
            v.disk.writer.files.borrow_mut().remove(SHARED);
        }
        assert_eq!(v.pull().unwrap().cursor, 1);
        assert!(v.selection.markers.borrow().is_empty());
        assert!(v.disk.state("draft").is_null());
        assert!(v.mutations().now_or_never().unwrap().unwrap().is_empty());
        assert_eq!(v.disk.text(SHARED).as_deref(), Some("remote"));
        assert_eq!(v.disk.text(COPY).as_deref(), current);
    }
}

#[test]
fn rename_into_selection_leaves_the_excluded_source_untouched() {
    let mut v = Vault::write_files(
        vec![page(2, false, vec![at("a", SHARED, 2, 2)])],
        &[("a", "remote")],
    );
    let source = "Archive/shared.md";
    v.disk.seed("a", source, 1, Some("original"));
    v.selection.excluded.insert(source.into());
    v.disk.put(source, "private");
    assert_eq!(v.pull().unwrap().cursor, 2);
    assert_eq!(v.disk.text(source).as_deref(), Some("private"));
    assert_eq!(v.disk.text(SHARED).as_deref(), Some("remote"));
    assert!(v.disk.trace.moves.borrow().is_empty());
}

#[test]
fn continuous_edits_exhaust_replanning_without_checkpointing_or_losing_the_last_edit() {
    let v = Vault::write_files(
        vec![page(3, false, vec![at("a", SHARED, 3, 3)])],
        &[("a", "remote")],
    );
    v.disk.seed("a", SHARED, 2, Some("base"));
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    v.gates.download_entry.pause("a");
    // Pause each attempt during download, then arm the next pause before applying it.
    for edit in ["one", "two", "three"] {
        assert!(run.as_mut().now_or_never().is_none());
        v.disk.put(SHARED, edit);
        v.gates.write.close();
        v.gates.download_entry.resume();
        assert!(run.as_mut().now_or_never().is_none());
        v.gates.download_entry.pause("a");
        v.gates.write.open();
    }
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "stale");
    v.drained();
    assert_eq!(v.trace.downloads.borrow().len(), 3);
    assert!(v.trace.checkpoints.borrow().is_empty());
    assert_eq!(v.disk.writer.files.borrow().len(), 1);
    assert_eq!(v.disk.text(SHARED).as_deref(), Some("three"));
    assert_eq!(v.trace.queued_edits.get(), 3);
    let row = v.disk.state("a");
    assert_eq!(row["remote"]["revision"], 2);
    assert_eq!(row["dirty"]["hash"], disk::hash(b"three"));
}

#[test]
fn rename_with_changed_content_moves_the_file_and_replaces_its_metadata() {
    let old = "Old/path.md";
    let new = "New/path.md";
    let incoming = State {
        blob_id: Some("new-blob".into()),
        updated_at: 2.,
        ..at("a", new, 2, 2)
    };
    let v = Vault::write_files(
        vec![page(2, false, vec![incoming])],
        &[("new-blob", "renamed content")],
    );
    v.disk.seed("a", old, 1, Some("old content"));

    let result = v.pull().unwrap();
    assert_eq!(result.cursor, 2);
    assert_eq!(result.totals.files_deleted, 0);
    assert!(
        !v.trace
            .plans
            .borrow()
            .iter()
            .flat_map(|app| &app.writes)
            .any(|write| matches!(write, Write::Remove { .. }))
    );
    assert_eq!(*v.disk.trace.moves.borrow(), [(old.into(), new.into())]);
    assert_eq!(v.disk.text(old), None);
    assert_eq!(v.disk.text(new).as_deref(), Some("renamed content"));
    assert_eq!(
        store::fixture::ask(&v.disk.tables, json!({"entry":"a"})),
        json!({
            "entryId":"a", "path":new, "revision":2, "blobId":"new-blob",
            "hash":disk::hash(b"renamed content"), "deleted":false, "updatedAt":2,
            "localMtime":null, "localSize":null
        })
    );
}

#[test]
fn superseding_without_a_replacement_keeps_only_historical_paths() {
    for deleted in [false, true] {
        let disk = Disk::default();
        let mut row = store::fixture::remote("a", SHARED, 3);
        row["deleted"] = json!(deleted);
        store::fixture::apply(&disk.tables, json!({"applyRemote":row})).unwrap();
        let app = Application::from_writes(
            Default::default(),
            vec![],
            vec![],
            vec![Write::Supersede {
                entry_id: "a".into(),
                incoming: None,
            }],
            vec![],
        );
        execute(&disk, &app, &|_| Ok(()))
            .now_or_never()
            .unwrap()
            .unwrap();
        if !deleted {
            row["path"] = Value::Null;
        }
        assert_eq!(disk.state("a")["remote"], row);
    }
}

#[test]
fn remote_copy_names_are_ignored_and_replanning_reuses_the_first_free_name() {
    for retry in [false, true] {
        let mut v = Vault::write_files(
            vec![page(
                3,
                false,
                vec![
                    at("d", COPY, 1, 1),
                    at("a", SHARED, 2, 1),
                    at("b", SHARED, 3, 1),
                ],
            )],
            &[("d", "ignored"), ("a", "first"), ("b", "second")],
        );
        let rules = crate::test_support::rules(false);
        v.selection.excluded.extend(
            [COPY, SHARED]
                .into_iter()
                .filter(|path| rules.select(path, false).excluded_by_device)
                .map(str::to_owned),
        );
        v.fail.stale_download.set(retry);
        assert_eq!(v.pull().unwrap().cursor, 3);
        assert!(!v.fail.stale_download.get());
        assert_eq!(v.disk.text(SHARED).as_deref(), Some("first"));
        assert_eq!(v.disk.text(COPY).as_deref(), Some("second"));
        assert_eq!(v.disk.writer.files.borrow().len(), 2);
        let events = v.disk.trace.conflicts.borrow();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].entry_id, "b");
        assert_eq!(events[0].reason, "remote_path_collision");
        assert_eq!(events[0].original_path, SHARED);
        assert_eq!(events[0].conflict_path.as_deref(), Some(COPY));
    }
}

#[test]
fn unobserved_edits_survive_a_full_window_at_both_concurrency_limits() {
    for (count, concurrency) in [(6, 1), (40, 10)] {
        let entries = (1..=count)
            .map(|i| at(&i.to_string(), &format!("{i}.txt"), i, 2))
            .collect();
        let mut v = Vault::write_files(vec![page(count, false, entries)], &[]);
        v.options.concurrency = concurrency;
        for i in 1..=count {
            let path = format!("{i}.txt");
            v.disk.seed(&i.to_string(), &path, 1, Some("base"));
            v.disk.put(&path, &format!("local {i}"));
            v.disk
                .blobs
                .insert(i.to_string(), format!("remote {i}").into_bytes());
        }
        assert_eq!(v.pull().unwrap().cursor, count);
        assert!(v.mutations().now_or_never().unwrap().unwrap().is_empty());
        assert_eq!(v.disk.trace.conflicts.borrow().len(), count as usize);
        for i in 1..=count {
            assert_eq!(
                v.disk.text(&format!("{i}.txt")).unwrap(),
                format!("remote {i}")
            );
            assert_eq!(
                v.disk
                    .text(&format!("{i}.sync-conflict-20260102-030405.txt"))
                    .unwrap(),
                format!("local {i}")
            );
        }
    }
}

#[test]
fn unobserved_edit_survives_remote_rename_or_delete() {
    for delete in [false, true] {
        let change = if delete {
            deleted("a", SHARED, 2, 2)
        } else {
            at("a", "moved.md", 2, 2)
        };
        let v = Vault::write_files(vec![page(2, false, vec![change])], &[("a", "remote")]);
        v.disk.seed("a", SHARED, 1, Some("base"));
        v.disk.put(SHARED, "local");
        assert_eq!(v.pull().unwrap().cursor, 2);
        assert_eq!(v.disk.text(SHARED), None);
        assert_eq!(
            v.disk.text("moved.md").as_deref(),
            (!delete).then_some("remote")
        );
        let conflicts = v.disk.trace.conflicts.borrow();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(
            v.disk
                .text(conflicts[0].conflict_path.as_ref().unwrap())
                .as_deref(),
            Some("local")
        );
    }
}

#[test]
fn competing_creation_preserves_both_copies_and_reports_only_the_final_name() {
    let mut v = Vault::write_files(vec![page(3, false, vec![at("a", "image.png", 3, 3)])], &[]);
    v.disk.blobs.insert("a".into(), vec![2]);
    v.disk.seed("a", "image.png", 2, Some("\0"));
    v.disk.edit("a", "image.png", "\x01", 2);
    v.disk.edits.competing_copy.replace(Some(vec![3]));
    assert_eq!(v.pull().unwrap().cursor, 3);
    let first = "image.sync-conflict-20260102-030405.png";
    let second = "image.sync-conflict-20260102-030405-2.png";
    let files = v.disk.writer.files.borrow();
    assert_eq!(files[first], [3]);
    assert_eq!(files[second], [1]);
    assert_eq!(files["image.png"], [2]);
    let conflicts = v.disk.trace.conflicts.borrow();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0].conflict_path.as_deref(), Some(second));
}

#[test]
fn incompatible_remote_warning_clears_once_on_rename_or_delete() {
    use crate::push::{
        blocked,
        ports::{MetadataContext, MetadataReader},
    };
    struct NoLocalChanges;
    impl MetadataReader for NoLocalChanges {
        type Error = String;
        async fn path(&self, _: &str, _: &MetadataContext) -> Result<String> {
            panic!("unexpected blocked local mutation")
        }
    }
    let path = "bad:name.md";
    for delete in [false, true] {
        let next = if delete {
            deleted("a", path, 2, 2)
        } else {
            at("a", "safe.md", 2, 2)
        };
        let mut v = Vault::write_files(
            vec![
                page(1, false, vec![at("a", path, 1, 1)]),
                page(2, false, vec![next]),
                page(2, false, vec![]),
            ],
            &[("a", "remote")],
        );
        v.selection.denied.insert(path.into());
        let warnings = || {
            blocked::list(v.disk.tables.as_ref(), &NoLocalChanges)
                .now_or_never()
                .unwrap()
                .unwrap()
        };
        v.pull().unwrap();
        assert!(v.disk.writer.files.borrow().is_empty());
        assert!(v.disk.state("a")["dirty"].is_null());
        assert_eq!(
            json!(warnings()),
            json!([{"path":path,"reason":"incompatible_path","encryptedSizeBytes":null,"maxFileSizeBytes":null}])
        );
        assert_eq!(v.trace.change_notices.get(), 1);
        v.pull().unwrap();
        assert!(warnings().is_empty());
        assert_eq!(
            v.disk.text("safe.md").as_deref(),
            (!delete).then_some("remote")
        );
        assert_eq!(v.trace.change_notices.get(), 2);
        v.pull().unwrap();
        assert_eq!(v.trace.change_notices.get(), 2);
    }
}

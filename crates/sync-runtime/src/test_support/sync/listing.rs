use super::*;

#[test]
fn metadata_drains_all_workers_and_reports_first_manifest_error() {
    let mut v = Vault::record_plans(vec![page(
        3,
        false,
        vec![state("a", 1), state("b", 2), state("c", 3)],
    )]);
    v.fail.decode = true;
    v.gates.decode_entry.pause("a");
    let service = PullService::new(
        Default::default(),
        &v,
        Options {
            concurrency: 2,
            ..options()
        },
    );
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.trace.decoded.borrow(), ["a", "b", "c"]);
    v.gates.decode_entry.resume();
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "a");
    v.drained();
}
#[test]
fn conflicting_revisions_abort_before_applying_the_window() {
    let first = state("a", 1);
    let second = State {
        revision: 2,
        encrypted_metadata: "renamed.md".into(),
        ..state("a", 2)
    };
    for (pages, decoded) in [
        (
            vec![page(2, false, vec![first.clone(), second.clone()])],
            vec![],
        ),
        (
            vec![page(2, true, vec![first]), page(2, false, vec![second])],
            vec!["a"],
        ),
    ] {
        let v = Vault::record_plans(pages);
        let service = PullService::new(
            Default::default(),
            &v,
            Options {
                window_size: 2,
                ..options()
            },
        );
        let error = service.pull_once().now_or_never().unwrap().err().unwrap();
        assert!(error.contains("conflicting revisions"), "{error}");
        assert_eq!(*v.trace.decoded.borrow(), decoded);
        assert!(v.trace.downloads.borrow().is_empty());
        assert!(v.trace.plans.borrow().is_empty());
        assert!(v.trace.checkpoints.borrow().is_empty());
        v.drained();
    }
}

#[test]
fn conflicting_prefetch_preserves_only_the_committed_checkpoint() {
    let mut v = Vault::write_files(
        vec![
            page(2, true, vec![state("a", 1)]),
            page(
                2,
                false,
                vec![State {
                    revision: 2,
                    ..state("a", 2)
                }],
            ),
        ],
        &[("a", "first revision")],
    );
    v.options.window_size = 1;
    assert!(v.pull().err().unwrap().contains("conflicting revisions"));
    assert_eq!(*v.trace.checkpoints.borrow(), [1]);
    assert_eq!(v.cursor.get(), 1);
    assert_eq!(v.disk.text("a.md").as_deref(), Some("first revision"));
    assert_eq!(v.disk.state("a")["remote"]["revision"], 1);
}

#[test]
fn recovery_rejects_conflicting_revisions_for_a_requested_entry() {
    let v = Vault::record_plans(vec![page(
        2,
        false,
        vec![
            state("a", 1),
            State {
                revision: 2,
                ..state("a", 2)
            },
        ],
    )]);
    assert!(
        v.recover_ids(&["a"])
            .unwrap_err()
            .contains("conflicting revisions")
    );
    assert!(v.trace.decoded.borrow().is_empty());
    assert!(v.trace.plans.borrow().is_empty());
    assert!(v.trace.downloads.borrow().is_empty());
}

#[test]
fn prefetch_stays_one_page_ahead_and_deduplicates_before_decrypt() {
    let v = Vault::record_plans(vec![
        page(3, true, vec![state("a", 1)]),
        page(3, true, vec![state("a", 1), state("b", 2)]),
        page(3, false, vec![state("c", 3)]),
    ]);
    v.gates.download_entry.pause("a");
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.trace.requests.borrow().len(), 2);
    assert_eq!(
        v.trace.requests.borrow()[1]["after"],
        json!({"entryId":"a","updatedSeq":1})
    );
    assert_eq!(v.trace.requests.borrow()[1]["targetCursor"], 3);
    assert_eq!(v.cursor.get(), 0);
    v.gates.download_entry.resume();
    let result = run.now_or_never().unwrap().unwrap();
    assert_eq!(result.totals.entries_applied, 3);
    assert_eq!(*v.trace.decoded.borrow(), ["a", "b", "c"]);
    assert_eq!(*v.trace.checkpoints.borrow(), [1, 2, 3]);
    assert_eq!(v.trace.progress.borrow().last(), Some(&(true, 3, 3)));
    v.drained();
}
#[test]
fn progress_counts_received_revisions_even_when_the_last_page_shrinks() {
    for removed in [false, true] {
        let end = if removed { vec![] } else { vec![state("e", 5)] };
        let v = Vault::record_plans(vec![
            page(5, true, vec![state("a", 1), state("b", 2)]),
            page(5, true, vec![state("c", 3), state("d", 4)]),
            page(5, false, end),
        ]);
        let count = if removed { 4 } else { 5 };
        let result = v.pull().unwrap();
        assert_eq!(result.cursor, 5);
        assert_eq!(result.totals.entries_applied, count as u64);
        assert!(v.trace.progress.borrow().contains(&(false, 2, 2)));
        assert_eq!(
            v.trace.progress.borrow().last(),
            Some(&(true, count, count))
        );
        assert!(
            v.trace
                .progress
                .borrow()
                .iter()
                .all(|&(sealed, done, total)| done <= total && (!sealed || total == count))
        );
    }
}
#[test]
fn progress_never_acknowledges_a_failed_checkpoint() {
    let mut v = Vault::record_plans(vec![
        page(4, true, vec![state("a", 1), state("b", 2)]),
        page(4, false, vec![state("c", 3), state("d", 4)]),
    ]);
    v.fail.checkpoint = Some(4);
    assert_eq!(v.pull().err().unwrap(), "checkpoint");
    assert_eq!(v.cursor.get(), 2);
    assert_eq!(v.trace.progress.borrow().last(), Some(&(true, 2, 4)));
}
#[test]
fn failed_prefetch_waits_for_the_current_checkpoint() {
    for metadata in [false, true] {
        let v = Vault::record_plans(vec![page(2, true, vec![state("a", 1)])]);
        let next = if metadata {
            let mut bad = state("b", 2);
            bad.encrypted_metadata = "invalid".into();
            Ok(page(2, false, vec![bad]))
        } else {
            Err("prefetch".into())
        };
        v.source.script().borrow_mut().push_back(next);
        v.gates.download_entry.pause("a");
        let service = v.service();
        let mut run = std::pin::pin!(service.pull_once());
        assert!(run.as_mut().now_or_never().is_none());
        assert!(v.source.script().borrow().is_empty());
        assert_eq!(v.cursor.get(), 0);
        assert!(v.trace.plans.borrow().is_empty());
        v.gates.download_entry.resume();
        let error = run.now_or_never().unwrap().err().unwrap();
        assert_eq!(error, if metadata { "b" } else { "prefetch" });
        assert_eq!(*v.trace.checkpoints.borrow(), [1]);
        assert_eq!(*v.trace.downloads.borrow(), ["a"]);
        assert_eq!(v.trace.plans.borrow().len(), 1);
        v.drained();
    }
}
#[test]
fn apply_error_wins_but_waits_for_outstanding_prefetch() {
    let mut v = Vault::record_plans(vec![page(2, true, vec![state("a", 1)])]);
    v.source
        .script()
        .borrow_mut()
        .push_back(Err("prefetch".into()));
    v.fail.apply = true;
    v.gates.next_page.close();
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    v.gates.next_page.open();
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "apply");
    assert_eq!(v.cursor.get(), 0);
    v.drained()
}
#[test]
fn workers_are_bounded_and_ready_groups_wait_for_manifest_order() {
    let v = Vault::record_plans(vec![page(
        12,
        false,
        (0..12)
            .map(|i| state(&char::from(b'a' + i).to_string(), u64::from(i) + 1))
            .collect(),
    )]);
    v.gates.download_entry.pause("a");
    v.gates.write.close();
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.trace.downloads.borrow(), ["a", "b", "c"]);
    assert!(v.trace.plans.borrow().is_empty());
    v.gates.download_entry.resume();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.slots.active.borrow().len(), 3);
    v.gates.write.open();
    assert_eq!(
        run.now_or_never().unwrap().unwrap().totals.files_written,
        12
    );
    assert_eq!(v.slots.peak.get(), 3);
    for (i, app) in v.trace.plans.borrow().iter().enumerate() {
        assert_eq!(
            app.files[0].path,
            format!("{}.md", char::from(b'a' + i as u8))
        )
    }
    v.drained()
}
#[test]
fn failed_later_worker_drains_earlier_download_without_writing() {
    let mut v = Vault::record_plans(vec![page(
        3,
        false,
        vec![state("a", 1), state("b", 2), state("c", 3)],
    )]);
    v.fail.content = Some("b".into());
    v.gates.download_entry.pause("a");
    let service = v.service();
    let mut run = std::pin::pin!(service.pull_once());
    assert!(run.as_mut().now_or_never().is_none());
    v.gates.download_entry.resume();
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "download");
    assert!(v.trace.plans.borrow().is_empty());
    v.drained()
}
#[test]
fn stale_retry_preserves_completed_groups_and_totals() {
    for retries in [1, 3] {
        let v = Vault::record_plans(vec![page(2, false, vec![state("a", 1), state("draft", 2)])]);
        v.fail.retry_apply.set(Some(("draft", retries)));
        let result = v.pull();
        assert_eq!(v.fail.retry_apply.get(), Some(("draft", 0)));
        if retries == 1 {
            assert_eq!(result.unwrap().totals.entries_applied, 2);
            assert_eq!(*v.trace.downloads.borrow(), ["a", "draft", "draft"])
        } else {
            assert_eq!(result.err().unwrap(), "stale");
            assert_eq!(v.cursor.get(), 0);
            assert_eq!(v.trace.plans.borrow().len(), 1)
        }
    }
}
#[test]
fn read_only_bypasses_journals_and_local_snapshots() {
    let v = Vault::record_plans(vec![page(1, false, vec![state("a", 1)])]);
    PullService::new(
        Default::default(),
        &v,
        Options {
            read_only: true,
            atomic_writes: false,
            ..options()
        },
    )
    .pull_once()
    .now_or_never()
    .unwrap()
    .unwrap();
    assert_eq!(v.trace.recoveries.get(), 0);
    let app = &v.trace.plans.borrow()[0];
    assert!(app.disk.is_empty());
    assert!(
        !app.writes
            .iter()
            .any(|w| matches!(w, Write::Journal { .. }))
    );
    assert!(matches!(app.writes[0], Write::Install { .. }));
}
#[test]
fn journal_precedes_store_commit_and_is_cleaned_afterwards() {
    let v = Vault::record_plans(vec![page(1, false, vec![state("a", 1)])]);
    PullService::new(
        Default::default(),
        &v,
        Options {
            atomic_writes: false,
            ..options()
        },
    )
    .pull_once()
    .now_or_never()
    .unwrap()
    .unwrap();
    let app = &v.trace.plans.borrow()[0];
    // Markdown keeps the replaced text so the install can compare it.
    assert!(matches!(app.writes[0], Write::Journal { text: true, .. }));
    assert!(matches!(app.writes[1], Write::Upsert { .. }));
    assert_eq!(app.cleanup, ["a"]);
}

fn marker() -> Marker {
    Marker {
        entry_id: "a".into(),
        path: "a.md".into(),
        revision: 1,
    }
}
#[test]
fn cached_exclusions_lookup_only_changed_ids_until_rules_change() {
    let cache = std::rc::Rc::new(SelectionCache::default());
    let mut v = Vault::record_plans(vec![page(1, false, vec![state("note", 1)])]);
    for i in 0..10_000 {
        let path = format!("Archive/{i}.md");
        v.selection.excluded.insert(path.clone());
        v.selection.markers.borrow_mut().push(Marker {
            entry_id: i.to_string(),
            path,
            revision: 1,
        });
    }
    v.selection.check.replace(Some(cache.begin(Some((0, 1)))));
    assert!(
        !has_newly_included_files(&v)
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    v.selection.check.replace(Some(cache.begin(Some((0, 1)))));
    assert_eq!(v.pull().unwrap().totals.entries_applied, 1);
    assert_eq!(v.selection.scans.get(), 1);
    assert_eq!(*v.selection.lookups.borrow(), [vec!["note"]]);
    v.selection.excluded.remove("Archive/1.md");
    v.selection.check.replace(Some(cache.begin(Some((0, 2)))));
    assert!(
        has_newly_included_files(&v)
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    assert_eq!(v.selection.scans.get(), 2);
}

#[test]
fn changed_recovery_target_preserves_the_marker_and_checkpoint() {
    let v = Vault::record_plans(vec![
        page(1, false, vec![]),
        page(2, false, vec![at("a", "a.md", 2, 2)]),
    ]);
    v.cursor.set(1);
    v.selection.markers.borrow_mut().push(marker());
    assert!(
        v.pull()
            .err()
            .unwrap()
            .contains("changed its target cursor")
    );
    assert_eq!(v.cursor.get(), 1);
    assert!(v.trace.plans.borrow().is_empty());
    let markers = v.selection.markers.borrow();
    assert_eq!(markers.len(), 1);
    assert_eq!(markers[0].entry_id, "a");
    assert_eq!(markers[0].revision, 1);
}

#[test]
fn newly_included_files_use_the_same_snapshot_then_clear_the_cached_marker() {
    let v = Vault::record_plans(vec![
        page(8, false, vec![]),
        page(8, false, vec![state("a", 1)]),
    ]);
    v.cursor.set(7);
    v.selection.markers.borrow_mut().push(marker());
    assert!(
        has_newly_included_files(&v)
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    assert_eq!(v.selection.remembered.get(), Some(true));
    assert_eq!(v.pull().unwrap().cursor, 8);
    assert_eq!(v.trace.requests.borrow()[0]["sinceCursor"], 7);
    assert_eq!(v.trace.requests.borrow()[1]["sinceCursor"], 0);
    assert_eq!(v.trace.requests.borrow()[1]["entryIds"], json!(["a"]));
    assert_eq!(v.trace.requests.borrow()[1]["targetCursor"], 8);
    assert!(v.selection.markers.borrow().is_empty());
    assert_eq!(v.selection.remembered.get(), Some(false));
}
#[test]
fn excluded_files_advance_without_downloading_and_failed_replays_keep_the_marker() {
    let mut v = Vault::record_plans(vec![page(1, false, vec![state("a", 1)])]);
    v.selection.excluded.insert("a.md".into());
    assert_eq!(v.pull().unwrap().cursor, 1);
    assert!(v.trace.downloads.borrow().is_empty());
    assert_eq!(v.selection.markers.borrow().len(), 1);
    assert_eq!(v.trace.progress.borrow().last(), Some(&(true, 1, 1)));
    v.selection.excluded.clear();
    v.source.script().borrow_mut().extend([
        Ok(page(2, false, vec![])),
        Ok(page(3, false, vec![state("a", 1)])),
    ]);
    assert!(v.pull().err().unwrap().contains("changed its target"));
    assert_eq!(v.cursor.get(), 1);
    assert_eq!(v.selection.markers.borrow().len(), 1);
}
#[test]
fn inclusion_replays_only_returning_paths_from_persisted_markers() {
    let pdf = at("pdf", "report.PDF", 1, 1);
    let archived = at("archive", "Archive/readme.md", 2, 1);
    let mut v = Vault::record_plans(vec![page(
        3,
        false,
        vec![pdf.clone(), archived.clone(), state("note", 3)],
    )]);
    v.selection.excluded.extend([
        pdf.encrypted_metadata.clone(),
        archived.encrypted_metadata.clone(),
    ]);
    assert_eq!(v.pull().unwrap().cursor, 3);
    assert_eq!(*v.trace.downloads.borrow(), ["note"]);
    let mut restarted = Vault::record_plans(vec![
        page(3, false, vec![]),
        page(3, false, vec![pdf]),
        page(3, false, vec![]),
        page(3, false, vec![archived.clone()]),
        page(3, false, vec![]),
    ]);
    restarted.cursor.set(v.cursor.get());
    restarted.selection.markers = v.selection.markers;
    restarted
        .selection
        .excluded
        .insert(archived.encrypted_metadata);
    restarted.pull().unwrap();
    assert_eq!(restarted.trace.requests.borrow()[0]["sinceCursor"], 3);
    assert_eq!(
        restarted.trace.requests.borrow()[1]["entryIds"],
        json!(["pdf"])
    );
    assert_eq!(*restarted.trace.downloads.borrow(), ["pdf"]);
    assert_eq!(restarted.selection.markers.borrow().len(), 1);
    assert_eq!(restarted.selection.markers.borrow()[0].entry_id, "archive");
    restarted.selection.excluded.clear();
    restarted.pull().unwrap();
    restarted.pull().unwrap();
    assert_eq!(*restarted.trace.downloads.borrow(), ["pdf", "archive"]);
    assert!(restarted.selection.markers.borrow().is_empty());
}

#[test]
fn failed_inclusion_keeps_its_revision_floor_until_a_valid_retry() {
    let newer = at("a", "a.md", 3, 3);
    let mut v = Vault::record_plans(vec![
        page(3, false, vec![newer.clone()]),
        page(3, false, vec![]),
        page(3, false, vec![newer.clone()]),
        page(3, false, vec![]),
        page(3, false, vec![at("a", "a.md", 2, 2)]),
        page(3, false, vec![]),
        page(3, false, vec![newer]),
    ]);
    v.selection.excluded.insert("a.md".into());
    v.pull().unwrap();
    v.selection.excluded.clear();
    v.fail.content = Some("a".into());
    assert_eq!(v.pull().err().unwrap(), "download");
    v.fail.content = None;
    v.pull().unwrap();
    assert!(v.trace.plans.borrow().is_empty());
    assert_eq!(*v.trace.downloads.borrow(), ["a"]);
    assert_eq!(v.selection.markers.borrow()[0].revision, 3);
    v.pull().unwrap();
    assert!(v.selection.markers.borrow().is_empty());
    assert_eq!(v.trace.plans.borrow().len(), 1);
}

#[test]
fn deferred_tombstone_and_replacement_share_the_same_snapshot() {
    let deleted = deleted("a", "paper.pdf", 2, 2);
    let mut v = Vault::write_files(
        vec![
            page(2, false, vec![deleted.clone()]),
            page(3, false, vec![at("b", "paper.pdf", 3, 1)]),
            page(3, false, vec![deleted]),
        ],
        &[("b", "replacement")],
    );
    v.disk.seed("a", "paper.pdf", 1, Some("old"));
    v.cursor.set(1);
    v.selection.excluded.insert("paper.pdf".into());
    v.pull().unwrap();
    assert_eq!(v.selection.markers.borrow()[0].revision, 2);
    assert_eq!(v.disk.text("paper.pdf").as_deref(), Some("old"));
    v.selection.excluded.clear();
    assert_eq!(v.pull().unwrap().cursor, 3);
    assert_eq!(v.trace.requests.borrow()[2]["entryIds"], json!(["a"]));
    assert_eq!(v.trace.requests.borrow()[2]["targetCursor"], 3);
    assert!(v.selection.markers.borrow().is_empty());
    assert_eq!(*v.trace.downloads.borrow(), ["b"]);
    assert_eq!(v.disk.text("paper.pdf").as_deref(), Some("replacement"));
    let old = v.disk.state("a");
    assert_eq!(old["remote"]["deleted"], true);
    assert_eq!(old["remote"]["revision"], 2);
    assert_eq!(v.disk.state("b")["local"]["path"], "paper.pdf");
}

#[test]
fn crash_after_entry_commit_clears_the_marker_without_replaying_the_write() {
    let v = Vault::record_plans(vec![page(1, false, vec![state("a", 1)])]);
    v.selection.markers.borrow_mut().push(marker());
    v.disk.seed("a", "a.md", 1, None);
    v.pull().unwrap();
    assert!(v.trace.plans.borrow().is_empty());
    assert!(v.selection.markers.borrow().is_empty());
    assert_eq!(v.trace.progress.borrow().last(), Some(&(true, 1, 1)));
}
#[test]
fn recovery_ignores_unrequested_ciphertext_and_never_moves_the_global_cursor() {
    let mut other = state("other", 1);
    other.encrypted_metadata = "invalid".into();
    let v = Vault::record_plans(vec![
        page(100, true, vec![other]),
        page(100, false, vec![state("a", 2)]),
    ]);
    v.cursor.set(90);
    v.recover_ids(&["a", "a"]).unwrap();
    assert_eq!(*v.trace.decoded.borrow(), ["a"]);
    assert_eq!(v.trace.requests.borrow()[0]["sinceCursor"], 0);
    assert_eq!(
        v.trace.requests.borrow()[1]["after"],
        json!({"entryId":"other","updatedSeq":1})
    );
    assert_eq!(v.trace.requests.borrow()[1]["entryIds"], json!(["a"]));
    assert_eq!(v.trace.requests.borrow()[1]["targetCursor"], 100);
    assert_eq!(v.cursor.get(), 90);
    assert!(v.trace.checkpoints.borrow().is_empty());
}
#[test]
fn recovery_rejects_stuck_pagination_and_older_snapshots_before_writes() {
    let v = Vault::record_plans(vec![
        page(9, false, vec![]),
        page(10, true, vec![state("other", 1)]),
        page(10, true, vec![state("other", 1)]),
    ]);
    v.cursor.set(10);
    assert_eq!(v.recover_ids(&["a"]).unwrap_err(), "behind");
    assert!(
        v.recover_ids(&["a"])
            .unwrap_err()
            .contains("did not advance")
    );
    assert!(v.trace.plans.borrow().is_empty());
    assert_eq!(v.cursor.get(), 10)
}
#[test]
fn recovery_requires_the_current_owner_even_across_batches() {
    let v = Vault::record_plans(vec![
        page(120, false, vec![state("a", 1)]),
        page(120, false, vec![]),
    ]);
    v.disk.seed("owner", "a.md", 2, None);
    let mut ids: Vec<_> = (0..100).map(|i| i.to_string()).collect();
    ids.push("a".into());
    ids.rotate_right(1);
    let error = v
        .service()
        .recover_entry_states(ids)
        .now_or_never()
        .unwrap()
        .unwrap_err();
    assert!(error.contains("current path owner owner"));
    assert!(v.trace.plans.borrow().is_empty());
    assert_eq!(
        v.trace.requests.borrow()[0]["entryIds"]
            .as_array()
            .unwrap()
            .len(),
        100
    );
    assert_eq!(
        v.trace.requests.borrow()[1]["entryIds"],
        json!(["99", "owner"])
    );
}
#[test]
fn pending_owner_is_requeued_before_any_writes() {
    let v = Vault::record_plans(vec![
        page(3, false, vec![state("a", 2)]),
        page(3, false, vec![state("owner", 1)]),
    ]);
    v.disk.seed("owner", "a.md", 1, None);
    v.disk.edit("owner", "a.md", "local", 1);
    let error = v.recover_ids(&["a"]).unwrap_err();
    assert_eq!(error, v.waiting(&["owner".into()]));
    assert!(v.trace.plans.borrow().is_empty());
    assert!(v.trace.downloads.borrow().is_empty());
}
#[test]
fn older_authenticated_revision_is_rejected_in_both_modes() {
    for recovery in [false, true] {
        let v = Vault::write_files(vec![page(7, false, vec![state("a", 1)])], &[("a", "old")]);
        v.disk.seed("a", "a.md", 5, Some("current"));
        let before = v.disk.state("a");
        if recovery {
            v.recover_ids(&["a"]).unwrap()
        } else {
            v.pull().unwrap();
        }
        assert_eq!(v.disk.state("a"), before);
        assert_eq!(v.disk.text("a.md").as_deref(), Some("current"));
        assert_eq!(*v.trace.rollbacks.borrow(), [json!(["a", "a.md", 5, 1])]);
        assert!(v.trace.plans.borrow().is_empty());
        assert!(v.trace.downloads.borrow().is_empty());
    }
}

#[test]
fn current_and_newer_revisions_are_allowed_in_both_modes() {
    for revision in [5, 6] {
        for recovery in [false, true] {
            let incoming = State {
                revision,
                ..state("a", 7)
            };
            let v = Vault::record_plans(vec![page(7, false, vec![incoming])]);
            v.disk.seed("a", "a.md", 5, None);
            if recovery {
                v.recover_ids(&["a"]).unwrap()
            } else {
                v.pull().unwrap();
            }
            assert!(v.trace.rollbacks.borrow().is_empty());
            assert!(
                v.trace
                    .plans
                    .borrow()
                    .iter()
                    .flat_map(|a| &a.writes)
                    .any(|w| matches!(w, Write::Upsert { row } if row.revision == Some(revision)))
            );
        }
    }
}

#[test]
fn two_remote_entries_sharing_a_path_create_one_conflict() {
    let v = Vault::record_plans(vec![page(
        2,
        false,
        vec![at("a", "shared.md", 1, 1), at("b", "shared.md", 2, 1)],
    )]);
    let result = v.pull().unwrap();
    assert_eq!(v.cursor.get(), 2);
    assert_eq!(result.totals.entries_applied, 2);
    assert_eq!(result.totals.files_written, 2);
    assert_eq!(result.totals.files_deleted, 0);
    assert_eq!(result.totals.conflicts_created, 1);
}

#[test]
fn moving_owners_wait_for_the_whole_chain_before_reassigning_paths() {
    for cycle in [false, true] {
        let second = if cycle {
            state("filler", 2)
        } else {
            at("c", "a.md", 2, 2)
        };
        let last_path = if cycle { "a.md" } else { "d.md" };
        let v = Vault::write_files(
            vec![
                page(3, true, vec![at("a", "b.md", 1, 2), second]),
                page(3, false, vec![at("b", last_path, 3, 2)]),
            ],
            &[
                ("a", "new a"),
                ("b", "new b"),
                ("c", "new c"),
                ("filler", "filler"),
            ],
        );
        for id in ["a", "b", "c"] {
            v.disk.seed(id, &format!("{id}.md"), 1, Some(id));
        }
        v.gates.next_page.close();
        let service = PullService::new(
            Default::default(),
            &v,
            Options {
                window_size: 2,
                ..options()
            },
        );
        let mut run = std::pin::pin!(service.pull_once());
        assert!(run.as_mut().now_or_never().is_none());
        assert_eq!(v.cursor.get(), 0);
        assert!(
            v.trace
                .plans
                .borrow()
                .iter()
                .all(|app| app.locks.entry_ids == ["filler"])
        );
        v.gates.next_page.open();
        let result = run.now_or_never().unwrap().unwrap();
        assert_eq!(result.cursor, 3);
        assert_eq!(v.cursor.get(), 3);
        assert_eq!(result.totals.entries_applied, 3);
        assert_eq!(result.totals.files_written, 3);
        assert_eq!(result.totals.conflicts_created, 0);
        assert_eq!(v.disk.text("b.md").as_deref(), Some("new a"));
        assert_eq!(v.disk.text(last_path).as_deref(), Some("new b"));
        assert_eq!(v.disk.state("a")["local"]["path"], "b.md");
        assert_eq!(v.disk.state("b")["local"]["path"], last_path);
        if cycle {
            assert_eq!(v.disk.text("filler.md").as_deref(), Some("filler"));
        } else {
            assert_eq!(v.disk.text("a.md").as_deref(), Some("new c"));
            assert!(v.disk.text("c.md").is_none());
        }
        let applied = v.trace.plans.borrow();
        let group = applied
            .iter()
            .find(|app| app.locks.entry_ids.iter().any(|id| id == "a"))
            .unwrap();
        let mut paths = group
            .writes
            .iter()
            .filter_map(|write| match write {
                Write::Upsert { row } => {
                    Some((row.entry_id.as_str(), row.path.as_deref().unwrap()))
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        paths.sort();
        let mut expected = vec![("a", "b.md"), ("b", last_path)];
        if !cycle {
            expected.push(("c", "a.md"));
        }
        assert_eq!(paths, expected);
        v.drained();
    }
}

#[test]
fn failed_download_preserves_only_complete_windows_before_the_first_deferred_move() {
    for swap in [false, true] {
        let (first, last) = if swap {
            (at("a", "b.md", 1, 2), at("b", "a.md", 3, 2))
        } else {
            (state("a", 1), state("b", 3))
        };
        let mut v = Vault::record_plans(vec![
            page(3, true, vec![first, state("filler", 2)]),
            page(3, false, vec![last]),
        ]);
        if swap {
            v.disk.seed("a", "a.md", 1, None);
            v.disk.seed("b", "b.md", 1, None);
        }
        v.fail.content = Some("b".into());
        let service = PullService::new(
            Default::default(),
            &v,
            Options {
                window_size: 2,
                ..options()
            },
        );
        assert_eq!(
            service.pull_once().now_or_never().unwrap().err().unwrap(),
            "download"
        );
        let applied = v.trace.plans.borrow();
        if swap {
            assert!(applied.is_empty());
            assert_eq!(v.cursor.get(), 0);
        } else {
            let ids: Vec<_> = applied
                .iter()
                .flat_map(|app| app.locks.entry_ids.iter().map(String::as_str))
                .collect();
            assert_eq!(ids, ["a", "filler"]);
            assert_eq!(v.cursor.get(), 2);
        }
        v.drained();
    }
}

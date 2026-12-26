use super::*;
use crate::{
    driver::Schedule,
    test_support::{faults::Point, run_ready},
};
use futures_util::FutureExt;
use sync_resources::memory::Stage;

const NOTE: &str = "notes/independent.md";

fn mobile(server: &Rc<Server>) -> Client {
    let client = Client::with_budget(server, pricing::mobile(64 << 20));
    client.0.upload_limit.set(u32::MAX.into());
    client.budget().enable_metrics();
    client
}

fn idle(client: &Client) {
    assert_eq!(
        client.stages().unwrap().pipeline_usage(),
        Default::default()
    );
    assert_eq!(
        client.budget().scheduling_snapshot().unwrap().transport,
        Default::default()
    );
    let usage = client.budget().usage();
    assert_eq!((usage.reserved, usage.retained, usage.pending), (0., 0., 0));
}

fn work(stage: Stage) -> Work {
    Work {
        stage,
        bytes: 0,
        priority: Priority::Bulk,
        purpose: Purpose::Other,
    }
}

#[test]
fn journal_quota_defers_only_the_manifest() {
    let server = Rc::default();
    let client = mobile(&server);
    client.0.cursor.set(32);
    client.edit(&manifests::sample());
    client.edit_at(id(3), NOTE, b"note");
    server.page(32, false);
    client.0.tables.fail_part.set(Some("quota"));
    let result = run_ready(
        client
            .queue()
            .push(vec![id(2).to_string(), id(3).to_string()], || false),
    )
    .unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(*server.commits.borrow(), [json!(id(3))]);
    assert!(server.manifest.writes.borrow().is_empty());
    assert!(client.state().editable_v3(crate::VAULT_KEY_VERSION));
    idle(&client);
}

#[test]
fn a_new_note_can_commit_before_the_first_manifest_block() {
    assert_eq!(blocks_before_note(false), 0);
}

#[test]
fn a_note_resuming_planning_can_also_commit_before_the_first_manifest_block() {
    assert_eq!(blocks_before_note(true), 0);
}

fn blocks_before_note(resume: bool) -> usize {
    let server = Rc::default();
    let client = mobile(&server);
    client.0.cursor.set(32);
    // Start both uploads with v3 drafts so legacy conversion doesn't
    // determine the order in which they reach the pipeline.
    for (entry, path, bytes) in [
        (id(2), PATH, manifests::sample()),
        (id(3), NOTE, b"note".to_vec()),
    ] {
        client.write_at(path, &bytes);
        let draft = block_on(
            client
                .blocks()
                .new_draft(entry, path, FileDigest::of(&bytes)),
        )
        .unwrap();
        block_on(client.blocks().write_block(draft)).unwrap();
    }
    if resume {
        // An interrupted plan still needs the ordinary planning pass.
        let note = client.0.tables.get(&id(3).to_string()).unwrap().state();
        block_on(client.blocks().start_plan(
            id(3),
            NOTE,
            FileDigest::of(b"note"),
            Some(note),
            true,
        ))
        .unwrap();
    }
    server.http_ms.set(7);
    let queue = client.queue();
    let mut push = Box::pin(queue.push(vec![id(2).to_string(), id(3).to_string()], || false));
    let stages = client.stages().unwrap();
    let disk = block_on(stages.request(0, work(Stage::Disk))).unwrap();
    assert!(push.as_mut().now_or_never().is_none());
    assert_eq!(client.0.snapshot_reads.get(), 0);
    client.0.now.update(|now| now + 11);
    drop(disk);
    let result = run_ready(push).unwrap();
    assert_eq!(result.mutations_pushed, 2);
    assert_eq!(*server.commits.borrow(), [json!(id(3)), json!(id(2))]);
    assert_eq!(client.0.cursor.get(), 33);
    let timing = client.budget().metrics().unwrap().stage_timings.unwrap();
    assert!(timing.disk.wait_ms >= 11.);
    assert!(timing.read_and_hash.calls >= 2);
    assert!(timing.cpu.calls >= 2);
    assert!(timing.http.calls >= 6);
    assert_eq!(timing.http.service_ms, timing.http.calls as f64 * 7.);
    idle(&client);
    server.blocks_at_note.get()
}

#[test]
fn a_new_note_installs_between_manifest_blocks_without_closing_a_gap() {
    for defer in [false, true] {
        let server = Rc::default();
        let sender = Client::new(&server);
        sender.push(0, &manifests::sample()).unwrap();
        let mut first = serde_json::to_value(server.remote()).unwrap();
        first["updatedSeq"] = json!(33);
        sender.write_at(NOTE, b"ok");
        block_on(sender.blocks().push(id(3), NOTE, 0, FileDigest::of(b"ok"))).unwrap();
        server.page(34, true);
        server.pages.borrow_mut()[0]["entries"]
            .as_array_mut()
            .unwrap()
            .insert(0, first);
        server.manifest.lose_sink.set(defer);
        let reader = mobile(&server);
        run_ready(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.writer().files.borrow()[NOTE], b"ok");
        // One GET for the root, one for the first block.
        assert_eq!(server.blocks_at_note.get(), 2);
        assert_eq!(reader.0.cursor.get(), if defer { 32 } else { 34 });
        assert_eq!(reader.writer().files.borrow().contains_key(PATH), !defer);
        idle(&reader);
    }
}

#[test]
fn stale_put_completion_never_commits_or_advances_the_cursor() {
    let server = Rc::default();
    let client = mobile(&server);
    client.0.cursor.set(32);
    client.edit(b"note");
    server.page(32, false);
    server.invalidate_put.set(true);
    let result = run_ready(client.queue().push(vec![], || false));
    assert!(matches!(result, Err(e) if e.contains("generation")));
    assert_eq!(server.puts.get(), 1);
    assert!(server.commits.borrow().is_empty());
    assert_eq!(client.0.cursor.get(), 32);
    assert!(client.state().dirty.is_some());
    idle(&client);
}

#[test]
fn cancellation_keeps_a_detached_put_charged_until_the_host_finishes() {
    let server = Rc::default();
    let client = mobile(&server);
    client.edit(b"note");
    server.page(0, false);
    server.stall_put.set(true);
    let queue = client.queue();
    let stages = client.stages().unwrap();
    let mut push = Box::pin(queue.push(vec![], || false));
    assert!(push.as_mut().now_or_never().is_none());
    let sent = server.late_body.borrow().as_ref().unwrap().0.len() as u64;
    let demand = || client.budget().scheduling_snapshot().unwrap().transport;
    assert!(sent > 0);
    assert_eq!((demand().queued, demand().in_flight), (0, sent));
    let free = block_on(stages.request(0, work(Stage::ReadAndHash))).unwrap();
    drop(free);
    stages.invalidate();
    assert!(run_ready(push).is_err());
    assert_eq!(stages.pipeline_usage().protected, 1);
    assert_eq!((demand().queued, demand().in_flight), (0, sent));
    assert!(client.budget().usage().retained > 0.);
    assert!(server.commits.borrow().is_empty());
    assert_eq!(client.0.cursor.get(), 0);
    drop(server.late_body.take());
    idle(&client);
}

#[test]
fn an_old_pull_cannot_install_or_checkpoint_after_a_block_boundary() {
    let server = Rc::default();
    Client::new(&server).push(0, &manifests::sample()).unwrap();
    server.page(33, true);
    let client = mobile(&server);
    let queue = client.queue();
    let mut pull = Box::pin(queue.pull(None));
    assert!(pull.as_mut().now_or_never().is_none());
    client.stages().unwrap().invalidate();
    assert!(run_ready(pull).is_err());
    assert_eq!(client.0.cursor.get(), 0);
    assert!(client.writer().files.borrow().is_empty());
    assert!(server.manifest.lease.borrow().is_none());
    idle(&client);
}

#[test]
fn a_soft_stop_does_not_dispatch_unpolled_siblings() {
    for reason in ["quota_exceeded", "stale_revision"] {
        let server = Rc::default();
        let client = mobile(&server);
        client.edit(b"first");
        client.edit_at(id(3), NOTE, b"second");
        server.page(0, false);
        server.reject_once.set(Some(reason));
        let result = run_ready(
            client
                .queue()
                .push(vec![id(2).to_string(), id(3).to_string()], || false),
        )
        .unwrap();
        assert_eq!(result.mutations_pushed, 0);
        assert_eq!(server.puts.get(), 1);
        assert_eq!(*server.commits.borrow(), [json!(id(2))]);
        assert_eq!(client.0.cursor.get(), 0);
        assert!(
            client
                .0
                .tables
                .get(&id(3).to_string())
                .unwrap()
                .has_pending()
        );
        idle(&client);
    }
}

#[test]
fn repeated_slow_renewal_releases_the_lease_without_reading() {
    let server = Rc::default();
    Client::new(&server).push(0, &manifests::sample()).unwrap();
    server.page(33, true);
    server.http_ms.set(500_000);
    let client = mobile(&server);
    let result = run_ready(client.queue().pull(None));
    assert!(matches!(result, Err(e) if e.contains("renewal took too long")));
    assert_eq!(server.manifest.renewals.get(), 1);
    assert!(server.manifest.requests.borrow().is_empty());
    assert!(server.manifest.lease.borrow().is_none());
    assert_eq!(client.0.cursor.get(), 0);
    idle(&client);
}

#[test]
fn a_lease_can_renew_while_waiting_for_the_bulk_http_slot() {
    let server = Rc::default();
    Client::new(&server).push(0, &manifests::sample()).unwrap();
    server.page(33, true);
    let client = mobile(&server);
    let queue = client.queue();
    let mut pull = Box::pin(queue.pull(None));
    let busy = block_on(client.stages().unwrap().request(0, work(Stage::Http))).unwrap();
    assert!(pull.as_mut().now_or_never().is_none());
    assert!(server.manifest.lease.borrow().is_some());
    assert!(server.manifest.requests.borrow().is_empty());
    client.0.now.update(|now| now + 500_000);
    drop(busy);
    run_ready(pull).unwrap();
    assert_eq!(server.manifest.renewals.get(), 1);
    assert!(server.manifest.lease.borrow().is_none());
    assert_eq!(client.0.cursor.get(), 33);
    idle(&client);
}

#[test]
fn stalled_manifest_put_pins_its_grant_and_journal_until_reconciliation() {
    let server = Rc::default();
    let client = mobile(&server);
    client.edit(&manifests::sample());
    server.page(0, false);
    server.stall_put.set(true);
    let queue = client.queue();
    let stages = client.stages().unwrap();
    let mut push = Box::pin(queue.push(vec![], || false));
    assert!(push.as_mut().now_or_never().is_none());
    assert!(server.late_body.borrow().is_some());
    assert_eq!(client.0.tables.uploads.borrow().len(), 2);
    stages.invalidate();
    assert!(run_ready(push).is_err());
    assert!(client.budget().usage().retained > 0.);
    assert!(server.commits.borrow().is_empty());
    assert_eq!(client.0.cursor.get(), 0);
    drop(server.late_body.take());
    idle(&client);
    assert!(client.state().dirty.is_some());
    assert_eq!(client.0.tables.uploads.borrow().len(), 2);
}

#[test]
fn push_uses_live_lookahead_during_assembly_and_between_batches() {
    let server = Rc::default();
    let client = mobile(&server);
    let ids = (2..=6)
        .map(|n| {
            client.edit_at(id(n), &format!("notes/{n}.md"), &[n as u8]);
            id(n).to_string()
        })
        .collect();
    server.page(0, false);
    let budget = client.budget();
    let mut targets = budget.scheduling_targets().unwrap();
    targets.lookahead = 1;
    // Shrink while assembling the first batch. Restore the starting width of
    // three on the first acknowledgement, before the next batch starts.
    let totals = RefCell::new(Vec::new());
    let report = |progress: crate::Progress| {
        if progress.total_entries == 1 {
            budget.set_scheduling_targets(targets)?;
        } else if progress.completed_entries == 1 {
            budget.set_scheduling_targets(budget.scheduling_snapshot().unwrap().baseline)?;
        }
        totals
            .borrow_mut()
            .push((progress.total_entries, progress.completed_entries));
        Ok(())
    };
    let mut queue = client.queue();
    queue.report = &report;
    let result = run_ready(queue.push(ids, || false)).unwrap();
    assert_eq!(result.mutations_pushed, 5);
    let totals = totals.into_inner();
    assert!(totals.contains(&(2, 1)));
    assert!(totals.contains(&(5, 2)));
    idle(&client);
}

#[test]
fn pull_splits_already_buffered_entries_when_the_window_shrinks() {
    use sync_resources::memory::ResourceProfile;
    let server = Rc::default();
    note_page(&server, 6);
    let budget = ByteBudget::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        Default::default(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let reader = Client::with_budget(&server, budget.clone());
    let stages = reader.stages().unwrap();
    let mut targets = budget.scheduling_targets().unwrap();
    let busy: Vec<_> = (0..targets.http_requests)
        .map(|_| {
            block_on(stages.request(
                0,
                Work {
                    purpose: Purpose::Control,
                    ..work(Stage::Http)
                },
            ))
            .unwrap()
        })
        .collect();
    targets.blocks = 1;
    targets.lookahead = 1;
    budget.enable_metrics();
    // The fifth metadata check happens with four files buffered but no
    // installs started. Hold HTTP to see exactly how many enter the pipeline.
    let check = || {
        if budget
            .metrics()
            .unwrap()
            .stage_timings
            .is_some_and(|t| t.cpu.calls == 5)
        {
            budget.set_scheduling_targets(targets)?;
        }
        Ok(())
    };
    let mut queue = reader.queue();
    queue.check = &check;
    let mut pull = Box::pin(queue.pull(None));
    assert!(pull.as_mut().now_or_never().is_none());
    assert_eq!(budget.scheduling_targets(), Some(targets));
    assert_eq!(stages.pipeline_usage().protected, 2);
    assert_eq!(reader.0.cursor.get(), 0);
    drop(busy);
    run_ready(pull).unwrap();
    assert_eq!(reader.0.cursor.get(), 6);
    assert_eq!(reader.writer().files.borrow().len(), 5);
    idle(&reader);
}

#[test]
fn control_throttling_reduces_http_only_for_live_adaptive_sessions() {
    let budget = ByteBudget::adaptive(
        sync_resources::memory::ResourceProfile::Cli,
        None,
        Default::default(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let client = Client::with_budget(&Rc::default(), budget);
    let blocks = client.blocks();
    for (error, expected) in [("lost", 12), ("throttled", 6), ("throttled", 6)] {
        let result =
            run_ready(blocks.control(Stage::Http, async { Err::<(), _>(error.to_owned()) }));
        assert_eq!(result.unwrap_err(), error);
        assert_eq!(
            client.budget().scheduling_targets().unwrap().http_requests,
            expected
        );
        idle(&client);
    }
}

#[test]
fn note_puts_can_open_one_more_slot_for_a_waiting_attachment() {
    let budget = ByteBudget::adaptive(
        sync_resources::memory::ResourceProfile::Cli,
        None,
        Default::default(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let server = Rc::<Server>::default();
    let client = Client::with_budget(&server, budget.clone());
    let queue = client.stages().unwrap();
    let busy: Vec<_> = (0..11)
        .map(|_| run_ready(queue.request(0, work(Stage::Http))).unwrap())
        .collect();
    let attachment = queue.request(0, work(Stage::Http));
    assert_eq!(budget.pending(), 1);
    server.http_ms.set(80);
    server.page(0, false);
    let ids = (2..10)
        .map(|n| {
            client.edit_at(id(n), &format!("notes/{n}.md"), &[n as u8]);
            id(n).to_string()
        })
        .collect();
    let result = run_ready(client.queue().push(ids, || false)).unwrap();
    assert_eq!(result.mutations_pushed, 8);
    assert_eq!(budget.scheduling_targets().unwrap().http_requests, 13);
    drop(run_ready(attachment).unwrap());
    drop(busy);
    idle(&client);
}

#[test]
fn stalled_first_request_does_not_hold_up_the_next_window() {
    let server = Rc::default();
    let client = mobile(&server);
    let ids = (2..=8)
        .map(|n| {
            client.edit_at(id(n), &format!("notes/{n}.md"), &[n as u8]);
            id(n).to_string()
        })
        .collect();
    server.page(0, false);
    server.stall_put.set(true);
    let queue = client.queue();
    let mut work = Box::pin(queue.push(ids, || false));
    assert!(work.as_mut().now_or_never().is_none());
    assert_eq!(server.commits.borrow().len(), 6);
    assert_eq!(client.0.cursor.get(), 0);
    client.stages().unwrap().invalidate();
    assert!(run_ready(work).is_err());
    drop(server.late_body.take());
    idle(&client);
}

fn push_schedule() -> RefCell<Schedule> {
    let mut schedule = Schedule::default();
    schedule.start().unwrap();
    schedule.queue(crate::driver::Work::Push);
    schedule.begin_batch(schedule.status().generation).unwrap();
    RefCell::new(schedule)
}

#[test]
fn a_live_save_precedes_the_rest_of_the_backlog_even_with_a_stalled_put() {
    let server = Rc::default();
    let client = mobile(&server);
    let schedule = push_schedule();
    for n in 2..=9 {
        client.edit_at(id(n), &format!("notes/{n}.md"), &[n as u8]);
    }
    // A foreground save arrives after the first window was planned.
    let saved = Cell::new(false);
    let report = |progress: crate::Progress| {
        if progress.completed_entries == 1 && !saved.replace(true) {
            client.edit_at(id(30), NOTE, b"new");
            schedule.borrow_mut().saved(NOTE);
        }
        Ok(())
    };
    server.page(0, false);
    let mut queue = client.queue();
    queue.schedule = Some(&schedule);
    queue.report = &report;
    server.stall_put.set(true);
    server.page(33, false);
    let mut work = Box::pin(queue.push(vec![], || false));
    assert!(work.as_mut().now_or_never().is_none());
    assert!(saved.get());
    assert_eq!(server.commits.borrow().len(), 8);
    let position = server
        .commits
        .borrow()
        .iter()
        .position(|id_| id_ == &json!(id(30)))
        .unwrap();
    assert!(position <= 2, "save committed at {position}");
    // The only active job now is the stalled PUT. No completion will
    // wake the loop when the next save arrives.
    let late = "notes/late.md";
    client.edit_at(id(31), late, b"late");
    server.page(33, false);
    schedule.borrow_mut().saved(late);
    assert!(work.as_mut().now_or_never().is_none());
    assert_eq!(server.commits.borrow().last(), Some(&json!(id(31))));
    client.stages().unwrap().invalidate();
    assert!(run_ready(work).is_err());
    drop(server.late_body.take());
    idle(&client);
}

#[test]
fn a_live_save_uses_protected_capacity_behind_a_full_attachment_window() {
    for count in [3, 5] {
        let server = Rc::default();
        let client = mobile(&server);
        let schedule = push_schedule();
        for n in 2..2 + count {
            client.edit_at(id(n), &format!("media/{n}.png"), &[n as u8]);
        }
        server.page(0, false);
        server.stall_put.set(true);
        let mut queue = client.queue();
        queue.schedule = Some(&schedule);
        let mut push = Box::pin(queue.push(vec![], || false));
        assert!(push.as_mut().now_or_never().is_none());
        let usage = client.stages().unwrap().pipeline_usage();
        assert_eq!((usage.bulk, usage.waiting, usage.protected), (1, 2, 0));
        assert!(server.late_body.borrow().is_some());
        assert!(server.commits.borrow().is_empty());

        // Leave a blocked attachment and both lookahead slots occupied.
        // Only the saved note can use the reserved foreground capacity.
        client.edit_at(id(30), NOTE, b"saved");
        server.page(0, false);
        schedule.borrow_mut().saved(NOTE);
        assert!(push.as_mut().now_or_never().is_none());
        assert_eq!(*server.commits.borrow(), [json!(id(30))]);
        assert_eq!(client.stages().unwrap().pipeline_usage(), usage);
        assert_eq!(client.0.cursor.get(), 0);

        client.stages().unwrap().invalidate();
        assert!(run_ready(push).is_err());
        drop(server.late_body.take());
        idle(&client);
    }
}

#[test]
fn a_second_save_of_the_same_note_does_not_wait_for_a_stalled_peer() {
    for during_commit in [false, true] {
        let server = Rc::default();
        let client = mobile(&server);
        let schedule = push_schedule();
        client.edit_at(id(2), "notes/first.md", b"stalled");
        client.edit_at(id(3), NOTE, b"first");
        server.page(0, false);
        server.stall_put.set(true);
        let faults = &client.0.tables.faults;
        if during_commit {
            faults.pause(Point::ServerCommitted, 1);
        }
        let mut queue = client.queue();
        queue.schedule = Some(&schedule);
        let mut push = Box::pin(queue.push(vec![], || false));
        assert!(push.as_mut().now_or_never().is_none());
        assert_eq!(*server.commits.borrow(), [json!(id(3))]);

        if during_commit {
            faults.assert_paused(Point::ServerCommitted);
            // The dispatched journal is immutable. Acknowledgement will
            // register the changed file as a fresh local edit.
            client.write_at(NOTE, b"next");
            schedule.borrow_mut().saved(NOTE);
            assert!(push.as_mut().now_or_never().is_none());
            assert!(!schedule.borrow().has_saves());
            assert_eq!(server.commits.borrow().len(), 1);
            faults.resume();
        } else {
            client.edit_at(id(3), NOTE, b"next");
            schedule.borrow_mut().saved(NOTE);
        }
        assert!(push.as_mut().now_or_never().is_none());
        assert_eq!(*server.commits.borrow(), [json!(id(3)), json!(id(3))]);
        let row = client.0.tables.get(&id(3).to_string()).unwrap();
        assert_eq!(row.base_revision, 2);
        assert!(!row.has_pending());
        assert_eq!(client.0.cursor.get(), 0);
        client.stages().unwrap().invalidate();
        assert!(run_ready(push).is_err());
        drop(server.late_body.take());
        idle(&client);
    }
}

#[test]
fn a_save_during_the_last_commit_precedes_the_next_page() {
    let server = Rc::default();
    let client = mobile(&server);
    let schedule = push_schedule();

    for n in 2..=100 {
        client.edit_at(id(n), &format!("notes/{n}.md"), b"other");
    }
    client.edit_at(id(101), NOTE, b"first");
    client.edit_at(id(102), "notes/next.md", b"stalled");
    server.page(0, false);
    server.page(33, false);
    let faults = &client.0.tables.faults;
    faults.pause(Point::ServerCommitted, 100);
    let report = |progress: crate::Progress| {
        if progress.completed_entries == 101 {
            server.stall_put.set(true);
        }
        Ok(())
    };
    let mut queue = client.queue();
    queue.schedule = Some(&schedule);
    queue.report = &report;
    let mut push = Box::pin(queue.push(vec![], || false));
    assert!(push.as_mut().now_or_never().is_none());
    faults.assert_paused(Point::ServerCommitted);
    assert_eq!(server.commits.borrow().last(), Some(&json!(id(101))));
    client.write_at(NOTE, b"next");
    schedule.borrow_mut().saved(NOTE);
    assert!(push.as_mut().now_or_never().is_none());
    assert!(!schedule.borrow().has_saves());
    faults.resume();

    assert!(push.as_mut().now_or_never().is_none());
    assert!(server.late_body.borrow().is_some());
    assert_eq!(server.commits.borrow().len(), 101);
    let row = client.0.tables.get(&id(101).to_string()).unwrap();
    assert_eq!(row.base_revision, 2);
    assert!(!row.has_pending());
    assert_eq!(client.0.cursor.get(), 0);
    client.stages().unwrap().invalidate();
    assert!(run_ready(push).is_err());
    drop(server.late_body.take());
    idle(&client);
}

fn note_page(server: &Rc<Server>, last: u32) {
    let sender = Client::new(server);
    sender.push(0, b"ok").unwrap();
    // All revisions reference the same block at independent paths.
    let remote = server.remote();
    let entries: Vec<_> = (2..=last)
        .map(|n| {
            let revision = Revision {
                entry_id: id(n),
                revision: 1,
                op: Operation::Upsert,
                content_ref: Some(remote.content_ref),
            };
            let meta = Metadata {
                path: format!("notes/{n}.md"),
                content_key_version: Some(KeyVersion::MIN),
                length: Some(2),
                sha256: Some(FileDigest::of(b"ok").sha256),
            };
            let cipher = sender.cipher().v3(id(1), KeyVersion::MIN);
            let mut item = json!(&remote);
            item["entryId"] = json!(id(n));
            item["updatedSeq"] = json!(n);
            item["encryptedMetadata"] =
                json!(block_on(cipher.seal_revision(revision, &meta)).unwrap());
            item
        })
        .collect();
    server.page(last as u64, false);
    server.pages.borrow_mut()[0]["entries"] = json!(entries);
}

fn two_note_pages(server: &Rc<Server>) {
    note_page(server, 103);
    let mut pages = server.pages.borrow_mut();
    let first = &mut pages[0];
    let mut tail = first["entries"].as_array_mut().unwrap().split_off(100);
    // The last sequence of the first page also owns a row on the next.
    tail[0]["updatedSeq"] = json!(101);
    first["hasMore"] = json!(true);
    first["nextAfter"] = json!({"updatedSeq": 101, "entryId": id(101)});
    pages.push_back(json!({"targetCursor":103,"hasMore":false,"entries":tail}));
}

#[test]
fn a_large_page_can_pause_for_saves_after_a_durable_prefix() {
    use crate::driver::{Action, Work};
    use sync_resources::memory::ResourceProfile;
    let server = Rc::default();
    note_page(&server, 501);
    {
        let mut pages = server.pages.borrow_mut();
        let page = &mut pages[0];
        let mut tail = page["entries"].as_array_mut().unwrap().split_off(100);
        // Sharing the sequence across the checkpoint must not skip a row.
        tail[100]["updatedSeq"] = json!(201);
        page["hasMore"] = json!(true);
        page["nextAfter"] = json!({"updatedSeq":101,"entryId":id(101)});
        pages.push_back(json!({"targetCursor":501,"hasMore":false,"entries":tail}));
    }
    server.batch_get.set(true);
    let budget = ByteBudget::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        Default::default(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let reader = Client::with_budget(&server, budget);
    let mut schedule = Schedule::default();
    schedule.start().unwrap();
    schedule.queue(Work::Pull);
    assert_eq!(
        schedule.begin_batch(schedule.status().generation),
        Some(Action::Pull)
    );
    let schedule = RefCell::new(schedule);
    let report = |progress: crate::Progress| {
        if progress.completed_entries == 125 {
            schedule.borrow_mut().saved(PATH);
        }
        Ok(())
    };
    let mut queue = reader.queue();
    queue.blocks.batches = Some(Default::default());
    queue.report = &report;
    queue.schedule = Some(&schedule);
    run_ready(queue.pull(None)).unwrap();
    assert_eq!(server.requests.borrow()[0]["limit"], 100);
    assert_eq!(server.requests.borrow()[1]["limit"], 1000);
    assert!(schedule.borrow().pull_paused());
    assert_eq!(reader.0.cursor.get(), 200);
    let files = reader.writer().files.borrow();
    assert!((200..500).contains(&files.len()));
    for n in 2..=201 {
        assert_eq!(files[&format!("notes/{n}.md")], b"ok");
    }
    idle(&reader);
}

#[test]
fn interrupted_pull_restarts_before_the_split_sequence_and_reuses_installed_notes() {
    let server = Rc::default();
    two_note_pages(&server);
    let mut resume = server.pages.borrow()[1].clone();
    let boundary = server.pages.borrow()[0]["entries"][99].clone();
    resume["entries"]
        .as_array_mut()
        .unwrap()
        .insert(0, boundary);
    server.pages.borrow_mut()[1]["targetCursor"] = json!(104);
    let reader = mobile(&server);
    assert_eq!(
        run_ready(reader.queue().pull(None)),
        Err("Invalid v3 entry snapshot".into())
    );
    assert_eq!(reader.0.cursor.get(), 100);
    assert_eq!(server.gets.get(), 100);
    assert_eq!(reader.writer().files.borrow().len(), 100);
    assert_eq!(server.requests.borrow()[1]["sinceCursor"], 0);
    assert_eq!(server.requests.borrow()[1]["targetCursor"], 103);

    server.pages.borrow_mut().push_back(resume);
    run_ready(reader.queue().pull(None)).unwrap();
    assert_eq!(server.requests.borrow()[2]["sinceCursor"], 100);
    assert_eq!(reader.0.cursor.get(), 103);
    assert_eq!(server.gets.get(), 102);
    let files = reader.writer().files.borrow();
    assert_eq!(files.len(), 102);
    for n in 2..=103 {
        assert_eq!(files[&format!("notes/{n}.md")], b"ok");
    }
    idle(&reader);
}

#[test]
fn a_save_after_page_planning_invalidates_an_absent_row() {
    let server = Rc::default();
    note_page(&server, 101);
    let reader = mobile(&server);
    let saved = Cell::new(false);
    let path = "notes/101.md";
    let report = |progress: crate::Progress| {
        if progress.completed_entries == 1 && !saved.replace(true) {
            let resources = Resources {
                entries: vec![id(101).to_string()],
                paths: vec![path.to_owned()],
            };
            let _guard = block_on(reader.0.coordinator.acquire(&resources, &[])).unwrap();
            reader.edit_at(id(101), path, b"local save");
        }
        Ok(())
    };
    let mut queue = reader.queue();
    queue.report = &report;
    queue.read_only = true;
    assert_eq!(
        run_ready(queue.pull(None)),
        Err(crate::session::PENDING_CHANGES.to_owned())
    );
    assert!(saved.get());
    assert_eq!(reader.writer().files.borrow()[path], b"local save");
    assert!(
        reader
            .0
            .tables
            .get(&id(101).to_string())
            .unwrap()
            .is_dirty()
    );
    assert_eq!(reader.0.cursor.get(), 0);
    idle(&reader);
}

#[test]
fn prefetch_only_lists_one_page_and_cannot_checkpoint_an_unfinished_install() {
    let server = Rc::default();
    two_note_pages(&server);
    server.batch_get.set(true);
    server.get_fault.set(Some("stall"));
    let reader = mobile(&server);
    let mut queue = reader.queue();
    queue.blocks.batches = Some(Default::default());
    let mut pull = Box::pin(queue.pull(None));
    for _ in 0..2 {
        assert!(pull.as_mut().now_or_never().is_none());
    }
    assert_eq!(server.requests.borrow().len(), 2);
    assert!(!server.get_batches.borrow().is_empty());
    assert!(!reader.writer().files.borrow().contains_key("notes/102.md"));
    reader.stages().unwrap().invalidate();
    assert!(run_ready(pull).is_err());
    assert_eq!(reader.0.cursor.get(), 0);
    drop(server.late_body.take());
    idle(&reader);
}

#[test]
fn first_download_groups_verified_notes_with_one_http_per_request() {
    for enabled in [false, true] {
        let server = Rc::default();
        note_page(&server, 6);
        let reader = mobile(&server);
        server.batch_get.set(enabled);
        let mut queue = reader.queue();
        queue.blocks.batches = Some(Default::default());
        let budget = reader.budget();
        let mut targets = budget.scheduling_targets().unwrap();
        targets.http_requests = 1;
        budget.set_scheduling_targets(targets).unwrap();
        run_ready(queue.pull(None)).unwrap();
        assert_eq!(reader.0.cursor.get(), 6);
        assert_eq!(reader.writer().files.borrow().len(), 5);
        let batches = server.get_batches.borrow();
        assert_eq!(batches.is_empty(), !enabled);
        assert_eq!(
            server.gets.get() as usize + batches.iter().sum::<usize>(),
            5
        );
        let requests = server.gets.get() as usize + batches.len();
        assert_eq!(
            budget.metrics().unwrap().stage_timings.unwrap().http.calls as usize,
            requests
        );
        idle(&reader);
    }
}

#[test]
fn a_partial_get_preserves_siblings_without_retrying_corrupt_or_denied_data() {
    for fault in [
        "not_attempted",
        "object_read_failed",
        "storage_timeout",
        "not_found",
        "server_update_required",
        "tamper",
        "trailing",
    ] {
        let server = Rc::default();
        note_page(&server, 3);
        server.batch_get.set(true);
        server.get_fault.set(Some(fault));
        let reader = mobile(&server);
        let mut queue = reader.queue();
        queue.blocks.batches = Some(Default::default());
        let result = run_ready(queue.pull(None));
        assert_eq!(*server.get_batches.borrow(), [2]);
        let transient = matches!(
            fault,
            "not_attempted" | "object_read_failed" | "storage_timeout"
        );
        assert_eq!(server.gets.get(), u32::from(transient), "{fault}");
        assert_eq!(result.is_ok(), transient, "{fault}");
        assert_eq!(
            reader.0.cursor.get(),
            if transient { 3 } else { 0 },
            "{fault}"
        );
        let expected = if transient {
            2
        } else if fault == "trailing" {
            0
        } else {
            1
        };
        assert_eq!(reader.writer().files.borrow().len(), expected, "{fault}");
        idle(&reader);
    }
}

#[test]
fn cancelled_download_keeps_every_contributing_buffer_until_the_host_finishes() {
    let server = Rc::default();
    note_page(&server, 3);
    server.batch_get.set(true);
    server.get_fault.set(Some("stall"));
    let reader = mobile(&server);
    let mut queue = reader.queue();
    queue.blocks.batches = Some(Default::default());
    let mut pull = Box::pin(queue.pull(None));
    server.wait_for_body(pull.as_mut());
    assert_eq!(*server.get_batches.borrow(), [2]);
    let demand = || reader.budget().scheduling_snapshot().unwrap().transport;
    let limit = 6 + 2 * (128 + 8);
    assert_eq!((demand().queued, demand().in_flight), (0, limit));
    reader.stages().unwrap().invalidate();
    assert!(run_ready(pull).is_err());
    let usage = reader.budget().usage();
    assert_eq!((demand().queued, demand().in_flight), (0, limit));
    assert!(usage.retained >= 2. * 2. * (128. + 8. + 6.));
    assert!(reader.writer().files.borrow().is_empty());
    assert_eq!(reader.0.cursor.get(), 0);
    drop(server.late_body.take());
    idle(&reader);
}

// The mobile profile and older servers use at most 500 rows after the first page.
fn paged_notes(server: &Rc<Server>, last: u32) {
    note_page(server, last);
    let mut pages = server.pages.borrow_mut();
    let mut listing = pages.pop_front().unwrap();
    let entries = listing["entries"].as_array_mut().unwrap();
    let mut limit = 100;
    while !entries.is_empty() {
        let page: Vec<_> = entries.drain(..entries.len().min(limit)).collect();
        let tail = page.last().unwrap();
        let after = (!entries.is_empty()).then(|| {
            json!({
                "entryId":tail["entryId"], "updatedSeq":tail["updatedSeq"]
            })
        });
        pages.push_back(json!({
            "targetCursor":last, "hasMore":after.is_some(), "nextAfter":after, "entries":page
        }));
        limit = 500;
    }
    server.batch_get.set(true);
}

#[test]
fn desktop_accepts_legacy_continuations_without_skipping_the_tail() {
    for (ram, limit) in [(None, 1000), (Some((8_u64 << 30) as f64), 2000)] {
        let server = Rc::default();
        paged_notes(&server, 702);
        let reader = Client::with_budget(
            &server,
            ByteBudget::adaptive(
                sync_resources::memory::ResourceProfile::ObsidianDesktop,
                ram,
                Default::default(),
                Default::default(),
                str::to_owned,
            )
            .unwrap(),
        );
        let mut queue = reader.queue();
        queue.blocks.batches = Some(Default::default());
        run_ready(queue.pull(None)).unwrap();
        assert_eq!(reader.0.cursor.get(), 702);
        assert_eq!(reader.writer().files.borrow().len(), 701);
        assert_eq!(server.requests.borrow()[1]["limit"], limit);
        idle(&reader);
    }
}

fn mobile_reader(server: &Rc<Server>) -> Client {
    let budget = ByteBudget::adaptive(
        sync_resources::memory::ResourceProfile::ObsidianMobile,
        None,
        Default::default(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let client = Client::with_budget(server, budget);
    client.0.upload_limit.set(u32::MAX.into());
    client
}

#[test]
fn a_save_during_next_page_authentication_cannot_strand_current_downloads() {
    use crate::driver::{Action, Work as Pending};
    let server = Rc::default();
    paged_notes(&server, 501);
    let reader = mobile_reader(&server);
    let mut schedule = Schedule::default();
    schedule.start().unwrap();
    schedule.queue(Pending::Pull);
    assert_eq!(
        schedule.begin_batch(schedule.status().generation),
        Some(Action::Pull)
    );
    let schedule = RefCell::new(schedule);

    let stages = reader.stages().unwrap();
    let targets = reader.budget().scheduling_targets().unwrap();
    let hold = |stage, count| {
        (0..count)
            .map(|_| {
                block_on(stages.request(
                    0,
                    Work {
                        purpose: Purpose::Control,
                        ..work(stage)
                    },
                ))
                .unwrap()
            })
            .collect::<Vec<_>>()
    };
    let http = hold(Stage::Http, targets.http_requests);
    let cpu = RefCell::new(None);
    let delayed = Cell::new(false);
    let check = || {
        if server.requests.borrow().len() == 2 && !delayed.replace(true) {
            cpu.replace(Some(hold(Stage::Cpu, targets.cpu_jobs)));
        }
        Ok(())
    };
    let mut queue = reader.queue();
    queue.blocks.batches = Some(Default::default());
    queue.schedule = Some(&schedule);
    queue.check = &check;
    let mut pull = Box::pin(queue.pull(None));
    assert!(pull.as_mut().now_or_never().is_none());
    assert!(delayed.get());
    schedule.borrow_mut().saved(PATH);
    drop(cpu.take());
    drop(http);
    run_ready(pull).unwrap();
    assert!(schedule.borrow().pull_paused());
    assert_eq!(reader.0.cursor.get(), 100);
    assert_eq!(reader.writer().files.borrow().len(), 100);
    idle(&reader);
}

#[test]
fn a_recovery_deferred_after_listing_leaves_a_gap_until_the_next_pull() {
    let server = Rc::default();
    paged_notes(&server, 801);
    let mut retry = server.pages.borrow().back().unwrap().clone();
    retry["entries"]
        .as_array_mut()
        .unwrap()
        .retain(|e| e["updatedSeq"].as_u64().unwrap() >= 750);
    let reader = mobile_reader(&server);
    let deferred = Cell::new(false);
    let report = |progress: crate::Progress| {
        if progress.completed_entries > 100
            && server.requests.borrow().len() == 3
            && !deferred.replace(true)
        {
            reader
                .0
                .coordinator
                .deferred_recovery([id(750).to_string()].into());
        }
        Ok(())
    };
    let mut queue = reader.queue();
    queue.blocks.batches = Some(Default::default());
    queue.report = &report;
    run_ready(queue.pull(None)).unwrap();
    assert!(deferred.get());
    assert_eq!(reader.0.cursor.get(), 749);
    assert!(!reader.writer().files.borrow().contains_key("notes/750.md"));
    assert_eq!(reader.writer().files.borrow().len(), 799);
    idle(&reader);

    reader.0.coordinator.deferred_recovery(Default::default());
    server.pages.borrow_mut().push_back(retry);
    run_ready(queue.pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 801);
    assert_eq!(reader.writer().files.borrow()["notes/750.md"], b"ok");
    assert_eq!(reader.writer().files.borrow().len(), 800);
    idle(&reader);
}

#[test]
fn a_retained_root_put_does_not_block_a_manifest_seal() {
    let server = Rc::<Server>::default();
    let client = desktop(&server);
    let budget = client.budget();
    server.retain_root.set(true);
    client.push(0, &manifests::sample()).unwrap();
    let size = server.late_body.borrow().as_ref().unwrap().0.len() as u64;
    assert_eq!(
        budget.scheduling_snapshot().unwrap().transport.in_flight,
        size
    );
    assert_eq!(budget.scheduling_snapshot().unwrap().active.http, 1);
    assert_eq!(server.commits.borrow().len(), 1);
    drop(server.late_body.take());
    idle(&client);
}

#[test]
fn a_detached_get_keeps_the_explicit_permit_after_session_invalidation() {
    let server = Rc::default();
    Client::new(&server).push(0, b"note").unwrap();
    server.page(33, true);
    let client = mobile(&server);
    let queue = client.queue();
    server.stall_get.set(true);
    let mut pull = Box::pin(queue.pull(None));
    server.wait_for_body(pull.as_mut());
    let size = server.late_body.borrow().as_ref().unwrap().0.len() as u64;
    client.stages().unwrap().invalidate();
    assert!(run_ready(pull).is_err());
    let snapshot = client.budget().scheduling_snapshot().unwrap();
    assert_eq!(snapshot.active.http, 1);
    assert_eq!(snapshot.transport.in_flight, size);
    assert_eq!(client.0.cursor.get(), 0);
    assert!(client.writer().files.borrow().is_empty());
    drop(server.late_body.take());
    idle(&client);
}

fn desktop(server: &Rc<Server>) -> Client {
    let budget = ByteBudget::adaptive(
        sync_resources::memory::ResourceProfile::ObsidianDesktop,
        None,
        Default::default(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let client = Client::with_budget(server, budget);
    client.0.upload_limit.set(u32::MAX.into());
    client
}

#[test]
fn waiting_for_put_can_prepare_one_successor_without_advancing_the_journal() {
    for parallel in [false, true] {
        let server = Rc::default();
        let client = if parallel {
            desktop(&server)
        } else {
            mobile(&server)
        };
        let source = manifests::sample();
        client.edit(&source);
        server.page(0, false);
        server.stall_put.set(true);
        let queue = client.queue();
        let mut push = Box::pin(queue.push(vec![], || false));
        server.wait_for_body(push.as_mut());
        let demand = || client.budget().scheduling_snapshot().unwrap().transport;
        if parallel {
            run_ready(std::future::poll_fn(|cx| {
                assert!(push.as_mut().poll(cx).is_pending());
                if demand().queued > 0 {
                    std::task::Poll::Ready(())
                } else {
                    std::task::Poll::Pending
                }
            }));
        }
        let first = server.late_body.borrow().as_ref().unwrap().0.len() as u64;
        let framed = source.len() as u64 + 2 * sync_content::v3::OVERHEAD as u64;
        assert_eq!(demand().in_flight, first);
        assert_eq!(demand().queued, if parallel { framed - first } else { 0 });
        assert_eq!(
            client.budget().scheduling_snapshot().unwrap().active.http,
            1
        );
        let stages = client.stages().unwrap();
        assert_eq!(stages.pipeline_usage().bulk, if parallel { 2 } else { 1 });
        let key = (
            id(2).to_string(),
            client.state().dirty.unwrap().mutation_id,
            "cursor".into(),
        );
        let cursor: Value = serde_json::from_str(&client.0.tables.uploads.borrow()[&key]).unwrap();
        assert_eq!(cursor["remaining"], 2);
        assert_eq!(cursor["last"]["size"], first);
        assert!(server.manifest.writes.borrow().is_empty());
        stages.invalidate();
        assert!(run_ready(push).is_err());
        assert_eq!((demand().queued, demand().in_flight), (0, first));
        assert_eq!(stages.pipeline_usage().bulk, 1);
        assert!(server.commits.borrow().is_empty());
        assert_eq!(client.0.cursor.get(), 0);
        drop(server.late_body.take());
        idle(&client);
    }
}

#[test]
fn an_error_or_exclusion_during_a_put_only_discards_the_successor() {
    for failure in [true, false] {
        let server = Rc::default();
        let client = desktop(&server);
        let bytes = manifests::sample();
        client.write(&bytes);
        server.pause_put.arm();
        if failure {
            server.manifest.fail_range_at.set(2);
        }
        server.lose_put.set(true);
        let engine = client.blocks();
        let mut push = Box::pin(engine.push(id(2), PATH, 0, FileDigest::of(&bytes)));
        run_ready(std::future::poll_fn(|cx| {
            assert!(push.as_mut().poll(cx).is_pending());
            if server.manifest.range_reads.get() == 2 {
                std::task::Poll::Ready(())
            } else {
                std::task::Poll::Pending
            }
        }));
        if !failure {
            client.0.excluded.borrow_mut().push(PATH.into());
        }
        server.pause_put.resume();
        // Even if preparation failed first, status and a byte-identical
        // retry of the first PUT must finish before we see its error.
        let expected = if failure {
            "Range read failed"
        } else {
            "Excluded block path"
        };
        assert_eq!(run_ready(push), Err(expected.into()));
        assert_eq!(*server.manifest.writes.borrow(), ["block"]);
        assert!(server.commits.borrow().is_empty());
        assert!(!server.cancelled.get());
        idle(&client);

        client.0.excluded.borrow_mut().clear();
        client.push(0, &bytes).unwrap();
        assert_eq!(
            *server.manifest.writes.borrow(),
            ["block", "block", "manifest"]
        );
        assert_eq!(server.commits.borrow().len(), 1);
        idle(&client);
    }
}

#[test]
fn only_a_new_immutable_plan_skips_copying_reused_ranges() {
    for (snapshot, resume, reads) in [(true, false, 1), (true, true, 2), (false, false, 2)] {
        let server = Rc::default();
        let client = desktop(&server);
        if !snapshot {
            client.0.upload_limit.set(u64::MAX);
        }
        let mut bytes = manifests::sample();
        client.push(0, &bytes).unwrap();
        assert_eq!(server.manifest.range_reads.replace(0), 2);
        *bytes.last_mut().unwrap() ^= 1;
        if resume {
            server.manifest.lose_declaration.set(true);
            assert!(client.push(1, &bytes).is_err());
        }
        client.push(1, &bytes).unwrap();
        assert_eq!(server.manifest.range_reads.get(), reads);
        idle(&client);
    }
}

#[test]
fn exclusion_during_the_only_fresh_put_stops_before_the_manifest() {
    let server = Rc::default();
    let client = desktop(&server);
    let mut source = manifests::sample();
    client.push(0, &source).unwrap();
    server.manifest.range_reads.set(0);
    server.manifest.writes.borrow_mut().clear();
    server.pause_put.arm();
    source[0] ^= 1;
    client.write(&source);
    let engine = client.blocks();
    let mut push = Box::pin(engine.push(id(2), PATH, 1, FileDigest::of(&source)));
    run_ready(std::future::poll_fn(|cx| {
        assert!(push.as_mut().poll(cx).is_pending());
        if server.pause_put.waiting.get() {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    }));
    assert_eq!(server.status.borrow()["missingCount"], 2);
    client.0.excluded.borrow_mut().push(PATH.into());
    server.pause_put.resume();
    assert_eq!(run_ready(push), Err("Excluded block path".into()));
    assert_eq!(server.manifest.range_reads.get(), 1);
    assert_eq!(*server.manifest.writes.borrow(), ["block"]);
    assert_eq!(server.status.borrow()["phase"], "open");
    assert_eq!(server.commits.borrow().len(), 1);
    idle(&client);
}

fn wait_for_reordered_block(server: &Server, mut task: std::pin::Pin<&mut impl Future>) {
    run_ready(std::future::poll_fn(|cx| {
        assert!(task.as_mut().poll(cx).is_pending());
        if server.pause_block.waiting.get() && server.manifest.requests.borrow().len() == 2 {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    }));
}

#[test]
fn a_missing_or_cancelled_head_discards_prefetched_blocks_and_the_private_stage() {
    for cancel in [true, false] {
        let server = Rc::default();
        let bytes = manifests::sample();
        Client::new(&server).push(0, &bytes).unwrap();
        let reader = desktop(&server);
        let remote = server.remote();
        let engine = reader.blocks();
        server.pause_block.arm();
        let mut pull = Box::pin(engine.install(&remote));
        wait_for_reordered_block(&server, pull.as_mut());
        if cancel {
            reader.stages().unwrap().invalidate();
            assert!(run_ready(pull).is_err());
            server.pause_block.resume();
        } else {
            server.manifest.fail_at.set(3);
            server.pause_block.resume();
            assert_eq!(run_ready(pull), Err("interrupted".into()));
        }
        assert_eq!(server.manifest.appends.get(), 0);
        assert!(server.manifest.lease.borrow().is_none());
        assert!(reader.writer().files.borrow().is_empty());
        idle(&reader);

        let retry = desktop(&server);
        retry.0.next.set(900);
        reader.0.tables.reopen_into(&retry.0.tables);
        run_ready(retry.blocks().install(&remote)).unwrap();
        assert_eq!(retry.writer().files.borrow()[PATH], bytes);
        assert!(server.manifest.lease.borrow().is_none());
        idle(&retry);
    }
}

#[test]
fn congestion_stops_prefetch_until_the_current_manifest_head_is_consumed() {
    let server = Rc::default();
    let bytes = manifests::sample();
    Client::new(&server).push(0, &bytes).unwrap();
    let reader = desktop(&server);
    let budget = reader.budget();
    let engine = reader.blocks();
    let remote = server.remote();
    budget.http_congested(reader.now());
    server.pause_block.arm();
    let mut pull = Box::pin(engine.install(&remote));
    run_ready(std::future::poll_fn(|cx| {
        assert!(pull.as_mut().poll(cx).is_pending());
        if server.pause_block.waiting.get() {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    }));
    let snapshot = budget.scheduling_snapshot().unwrap();
    assert_eq!(snapshot.pipeline.bulk, 1);
    assert!(snapshot.transport.in_flight > 0);
    assert_eq!(
        snapshot.transport.download_window,
        snapshot.transport.in_flight
    );
    assert_eq!(server.manifest.requests.borrow().len(), 1);
    assert!(reader.writer().files.borrow().is_empty());
    server.pause_block.resume();
    run_ready(pull).unwrap();
    assert_eq!(reader.writer().files.borrow()[PATH], bytes);
    assert_eq!(server.manifest.requests.borrow().len(), 3);
    idle(&reader);
}

#[test]
fn out_of_order_gets_keep_the_prefix_private_and_recheck_local_ownership() {
    for edit in [false, true] {
        let server = Rc::default();
        let bytes = manifests::sample();
        Client::new(&server).push(0, &bytes).unwrap();
        let reader = desktop(&server);
        let remote = server.remote();
        let engine = reader.blocks();
        server.pause_block.arm();
        let mut pull = Box::pin(engine.install(&remote));
        wait_for_reordered_block(&server, pull.as_mut());
        let snapshot = reader.budget().scheduling_snapshot().unwrap();
        assert_eq!(snapshot.pipeline.bulk, 2);
        assert_eq!(snapshot.active.http, 1);
        assert!(snapshot.transport.in_flight > 0);
        assert_eq!(server.manifest.appends.get(), 0);
        assert!(reader.writer().files.borrow().is_empty());
        assert_eq!(reader.0.cursor.get(), 0);
        if edit {
            reader.write(b"concurrent edit");
        }
        server.pause_block.resume();
        let result = run_ready(pull);
        assert_eq!(server.manifest.appends.get(), 2);
        if edit {
            assert!(result.is_err());
            assert_eq!(reader.writer().files.borrow()[PATH], b"concurrent edit");
        } else {
            result.unwrap();
            assert_eq!(reader.writer().files.borrow()[PATH], bytes);
        }
        assert!(server.manifest.lease.borrow().is_none());
        idle(&reader);
    }
}

#[test]
fn parallel_gets_share_a_confirmed_renewal_and_release_a_failed_lease_once() {
    for lost in [false, true] {
        let server = Rc::default();
        let bytes = manifests::sample();
        Client::new(&server).push(0, &bytes).unwrap();
        let reader = desktop(&server);
        let remote = server.remote();
        let engine = reader.blocks();
        server.age_after_members.set(true);
        server.pause_renewal.arm();
        server.fail_renewal.set(lost);
        let mut pull = Box::pin(engine.install(&remote));
        let framed = bytes.len() as u64 + 2 * sync_content::v3::OVERHEAD as u64;
        run_ready(std::future::poll_fn(|cx| {
            assert!(pull.as_mut().poll(cx).is_pending());
            if server.pause_renewal.waiting.get()
                && reader
                    .budget()
                    .scheduling_snapshot()
                    .unwrap()
                    .transport
                    .queued
                    == framed
            {
                std::task::Poll::Ready(())
            } else {
                std::task::Poll::Pending
            }
        }));
        let snapshot = reader.budget().scheduling_snapshot().unwrap();
        assert_eq!(snapshot.active.http, 1);
        assert_eq!(snapshot.transport.in_flight, 0);
        assert_eq!(server.manifest.requests.borrow().len(), 1);
        server.pause_renewal.resume();
        let result = run_ready(pull);
        if lost {
            assert_eq!(result, Err("lost lease renewal".into()));
            assert_eq!(server.manifest.requests.borrow().len(), 1);
            assert!(reader.writer().files.borrow().is_empty());
        } else {
            result.unwrap();
            assert_eq!(server.manifest.renewals.get(), 1);
            assert_eq!(server.manifest.requests.borrow().len(), 3);
            assert_eq!(reader.writer().files.borrow()[PATH], bytes);
        }
        assert!(server.manifest.lease.borrow().is_none());
        idle(&reader);
    }
}

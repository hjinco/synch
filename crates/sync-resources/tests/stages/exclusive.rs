use super::*;
use std::{cell::Cell, future::pending};

#[test]
fn adaptive_mobile_keeps_room_for_notes_at_the_new_bulk_limit() {
    let memory = Memory::adaptive(
        ResourceProfile::ObsidianMobile,
        None,
        Default::default(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let file = run_immediate(memory.request_whole_file(248 * MIB, Purpose::Other)).unwrap();
    let note = run_immediate(memory.request_whole_file(8 * MIB, Purpose::Note)).unwrap();
    assert_eq!(memory.usage().reserved, (256 * MIB) as f64);
    let next = memory.request_bulk(1);
    drop(note);
    assert_eq!(memory.pending(), 1);
    drop(file);
    drop(run_immediate(next).unwrap());
    idle(&memory);
}

#[test]
fn ordinary_prices_wait_for_contention_and_preserve_note_capacity() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let busy = run_immediate(memory.request_bulk(1)).unwrap();
    let mut file = Box::pin(queue.start_whole_file(0, bulk(Stage::Disk, 55), MIB));
    assert!(file.as_mut().now_or_never().is_none());
    let note = run_immediate(memory.request_whole_file(8 * MIB, Purpose::Note)).unwrap();
    drop(busy);
    let job = run_immediate(file).unwrap();
    assert_eq!(memory.usage().reserved, (64 * MIB) as f64);
    assert_eq!(queue.pipeline_usage().bulk, 1);
    drop((job, note));
    idle(&memory);
}

#[test]
fn exceeding_just_the_bulk_share_evicts_caches_and_drains_zero_byte_grants() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let cache = memory.create_cache(8).unwrap();
    cache.put_owned("v", "a", "m", vec![0; 4]);
    cache.put_owned("v", "b", "m", vec![0; 4]);
    let zero = run_immediate(queue.request(0, edit(Stage::Cpu, 0))).unwrap();
    let mut file = Box::pin(queue.start_whole_file(0, edit(Stage::Disk, 56), 1));
    assert!(file.as_mut().now_or_never().is_none());
    assert_eq!(memory.usage().cached, 0.);
    assert_eq!(memory.metrics().unwrap().evictions, 2);
    drop(zero.permit);
    assert_eq!(memory.pending(), 1);
    drop(zero.reservation);
    let job = run_immediate(file).unwrap();
    cache.put_owned("v", "b", "m", vec![0; 4]);
    assert_eq!(memory.usage().cached, 0.);
    let later = queue.request(0, edit(Stage::Cpu, 0));
    let bytes = memory.request_bounded(1);
    assert_eq!(memory.pending(), 2);
    assert_eq!(memory.usage().reserved, (56 * MIB + 1) as f64);
    assert_eq!(memory.metrics().unwrap().peak_exclusive_overage, 0.);
    assert!(job.reservation().try_grow_to(57 * MIB).is_err());
    drop(job);
    drop((run_immediate(later).unwrap(), run_immediate(bytes).unwrap()));
    idle(&memory);
}

#[test]
fn older_jobs_finish_but_new_notes_and_other_files_cannot_pass_the_barrier() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let first = run_immediate(queue.start(0, bulk(Stage::Disk, 50), 0)).unwrap();
    let older = memory.request_bulk(10 * MIB);
    let large = memory.request_whole_file(90 * MIB, Purpose::Other);
    let later = peer.request(0, edit(Stage::Cpu, 1));
    let last = memory.request_whole_file(100 * MIB, Purpose::Other);
    assert_eq!(memory.pending(), 4);
    // Ordinary continuations and lease renewal must still be able to drain.
    run_immediate(first.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
    drop(run_immediate(first.control(Stage::Http)).unwrap());
    run_immediate(first.stage(Stage::Cpu, async |_, _| Ok(()))).unwrap();
    drop(first);
    let earlier = run_immediate(older).unwrap();
    assert_eq!(memory.pending(), 3);
    drop(earlier);
    let file = run_immediate(large).unwrap();
    assert_eq!(memory.pending(), 2);
    drop(file);
    let note = run_immediate(later).unwrap();
    assert_eq!(memory.pending(), 1);
    drop(note);
    drop(run_immediate(last).unwrap());
    idle(&memory);
    let metrics = memory.metrics().unwrap();
    assert_eq!(metrics.peak_exclusive_overage, (36 * MIB) as f64);
    assert_eq!(metrics.peak_legacy_overage, 0.);
}

#[test]
fn exclusive_stages_share_one_peak_until_a_cancelled_host_finishes_after_restart() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let late = Cell::new(None);
    let mut job = Box::pin(queue.guard(0, async {
        let file = queue
            .start_whole_file(0, bulk(Stage::Disk, 80), MIB)
            .await?;
        file.stage(Stage::Disk, async |grant, _| {
            let _body = grant.hold(80 * MIB)?;
            assert!(grant.hold(1).is_err());
            Ok(())
        })
        .await?;
        drop(file.control(Stage::Http).await?);
        file.stage(Stage::Http, async |_, permit| {
            late.set(Some(permit));
            pending::<Result<(), String>>().await
        })
        .await
    }));
    assert!(job.as_mut().now_or_never().is_none());
    queue.invalidate();
    assert!(run_immediate(job).is_err());
    assert!(run_immediate(queue.start_whole_file(0, bulk(Stage::Cpu, 70), 0)).is_err());
    let restarted = queue.request(1, edit(Stage::Cpu, 1));
    assert_eq!(memory.pending(), 1);
    assert_eq!(queue.pipeline_usage().bulk, 1);
    assert_eq!(memory.usage().reserved, (81 * MIB) as f64);
    let metrics = memory.metrics().unwrap();
    assert_eq!(metrics.peak_charged, (81 * MIB) as f64);
    assert_eq!(metrics.peak_retained, metrics.peak_charged);
    assert_eq!(metrics.peak_exclusive_overage, (17 * MIB) as f64);
    let (next, ()) = run_ready(join(restarted, async { drop(late.take()) }));
    drop(next.unwrap());
    idle(&memory);
}

#[test]
fn cancelling_a_queued_or_unclaimed_file_reselects_other_sessions() {
    for unclaimed in [false, true] {
        let memory = mobile(1);
        let queue = memory.stages().unwrap();
        let peer = memory.stages().unwrap();
        let busy = run_immediate(memory.request_bounded(0)).unwrap();
        let mut file = Box::pin(queue.start_whole_file(0, bulk(Stage::Disk, 70), 0));
        assert!(file.as_mut().now_or_never().is_none());
        let note = peer.request(0, edit(Stage::Http, 1));
        if unclaimed {
            busy.release();
        }
        assert_eq!(memory.pending(), if unclaimed { 1 } else { 2 });
        let (next, ()) = run_ready(join(note, async { queue.invalidate() }));
        assert!(run_immediate(file).is_err());
        drop(next.unwrap());
        assert_eq!(
            memory.metrics().unwrap().cancellations,
            u64::from(!unclaimed)
        );
        drop(busy);
        idle(&memory);
    }
}

#[test]
fn full_lookahead_wakes_a_whole_file_without_loosening_speculative_limits() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let large = bulk(Stage::Disk, 72);
    assert!(run_immediate(queue.start(0, large, 0)).is_err());
    assert!(queue.try_start(0, large, 0, async |_| Ok(())).is_err());
    let first = run_immediate(queue.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
    let mut waiters = (0..2)
        .map(|_| Box::pin(queue.start(0, bulk(Stage::Disk, 1), 0)))
        .collect::<Vec<_>>();
    for w in &mut waiters {
        assert!(w.as_mut().now_or_never().is_none());
    }
    let mut file = Box::pin(peer.start_whole_file(0, large, 0));
    assert!(file.as_mut().now_or_never().is_none());
    assert_eq!(memory.pending(), 2);
    let (file, ()) = run_ready(join(file, async {
        drop((first, waiters));
    }));
    let file = file.unwrap();
    assert_eq!(queue.pipeline_usage().bulk, 1);
    assert_eq!(memory.usage().reserved, (72 * MIB) as f64);
    drop(file);
    idle(&memory);
}

#[test]
fn fifo_keeps_legacy_growth_separate_and_reprices_only_after_final_release() {
    let memory = Memory::new(Some(10.), str::to_owned).unwrap();
    let legacy = run_immediate(memory.request(1.)).unwrap();
    let first = memory.request_whole_file(12, Purpose::Other);
    let second = memory.request_bounded(0);
    legacy.retain(14.).unwrap();
    memory.enable_metrics();
    drop(legacy);
    let file = run_immediate(first).unwrap();
    let late = file.hold(12).unwrap();
    assert!(file.retain(1.).is_err());
    assert!(file.try_grow_to(13).is_err());
    file.release();
    let retry = memory.request_whole_file(18, Purpose::Other);
    assert_eq!(memory.pending(), 2);
    drop(late);
    let zero = run_immediate(second).unwrap();
    assert_eq!(memory.pending(), 1);
    drop(zero);
    drop(run_immediate(retry).unwrap());
    let metrics = memory.metrics().unwrap();
    assert_eq!(metrics.peak_charged, 18.);
    assert_eq!(metrics.peak_legacy_overage, 4.);
    assert_eq!(metrics.peak_exclusive_overage, 8.);
    idle(&memory);
}

#[test]
fn strict_budgets_control_work_and_invalid_sizes_never_get_an_overage() {
    let cli = Memory::adaptive(
        ResourceProfile::Cli,
        None,
        Default::default(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    for memory in [cli, Memory::bounded(10, str::to_owned).unwrap()] {
        let oversized = memory.bulk_capacity() + 1;
        assert!(run_immediate(memory.request_whole_file(oversized, Purpose::Other)).is_err());
        idle(&memory);
    }
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    assert!(run_immediate(memory.request_whole_file(65 * MIB, Purpose::Control)).is_err());
    assert!(run_immediate(memory.request_whole_file(1 << 53, Purpose::Note)).is_err());
    assert!(run_immediate(queue.start_whole_file(0, bulk(Stage::Cpu, 1), u64::MAX)).is_err());
    assert_eq!(memory.metrics(), Some(Default::default()));
    idle(&memory);
}

#[test]
fn watcher_read_and_record_can_finish_while_an_exclusive_file_waits() {
    let memory = mobile(1);
    let queue = std::rc::Rc::new(memory.stages().unwrap());
    let watcher = LocalStages::new(Some(&queue), || 0.);
    let other = mobile(1);
    let foreign = run_immediate(other.request_bulk(1)).unwrap();
    assert!(watcher.bind_event(&foreign).is_err());
    let grant = run_immediate(memory.request_bulk(1)).unwrap();
    watcher.bind_event(&grant).unwrap();
    let file = memory.request_whole_file(70 * MIB, Purpose::Other);
    run_immediate(watcher.event(Purpose::Other, async { Ok(()) })).unwrap();
    run_immediate(watcher.metadata(async { Ok(()) })).unwrap();
    let late = run_immediate(watcher.disk(async |hold| Ok(hold))).unwrap();
    drop(grant);
    assert_eq!(memory.pending(), 1);
    drop(late);
    let file = run_immediate(file).unwrap();
    let mut delete = Box::pin(watcher.reserve_delete());
    assert!(delete.as_mut().now_or_never().is_none());
    drop(file);
    let guard = run_immediate(delete).unwrap().unwrap();
    let next = memory.request_whole_file(72 * MIB, Purpose::Other);
    run_immediate(watcher.metadata(async { Ok(()) })).unwrap();
    assert_eq!(memory.pending(), 1);
    drop(guard);
    drop(run_immediate(next).unwrap());
    idle(&memory);
}

#[test]
fn failure_releases_the_exclusive_grant_and_a_retry_rechecks_its_price() {
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let file = run_immediate(queue.start_whole_file(0, bulk(Stage::Disk, 72), 0)).unwrap();
    let next = memory.request_bulk(1);
    let failed: Result<(), String> =
        run_immediate(file.stage(Stage::Disk, async |_, _| Err("changed".into())));
    assert_eq!(failed.unwrap_err(), "changed");
    drop(file);
    let peer = run_immediate(next).unwrap();
    let small = run_immediate(queue.start_whole_file(0, bulk(Stage::Disk, 2), 0)).unwrap();
    assert_eq!(memory.usage().reserved, (2 * MIB + 1) as f64);
    drop((small, peer));
    idle(&memory);
}

#[test]
fn enabling_metrics_mid_file_and_closing_the_budget_keeps_the_exact_charge() {
    let memory = Memory::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        desktop_caps(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let oversized = memory.resource_limits().unwrap().bytes + 1;
    let file = run_immediate(memory.request_whole_file(oversized, Purpose::Other)).unwrap();
    let held = file.hold(1).unwrap();
    memory.enable_metrics();
    let blocked = memory.request_whole_file(oversized, Purpose::Other);
    memory.cancel("closed".into());
    assert_eq!(run_immediate(blocked).err().as_deref(), Some("closed"));
    file.release();
    assert_eq!(memory.usage().reserved, oversized as f64);
    drop(held);
    idle(&memory);
    assert_eq!(
        memory.metrics().unwrap(),
        AdmissionMetrics {
            peak_charged: oversized as f64,
            peak_retained: 1.,
            peak_pending: 1,
            peak_exclusive_overage: 1.,
            waits: 1,
            cancellations: 1,
            ..Default::default()
        }
    );
}

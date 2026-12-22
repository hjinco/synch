use super::*;
use std::rc::Rc;

fn desktop() -> Memory {
    Memory::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        desktop_caps(),
        Default::default(),
        str::to_owned,
    )
    .unwrap()
}

#[test]
fn only_scheduled_budgets_accept_positive_targets_within_resolved_caps() {
    let memory = mobile(1);
    let original = memory.scheduling_snapshot().unwrap();
    let baseline = original.baseline;
    assert_eq!(original.targets, baseline);
    for value in [0, u64::MAX] {
        for targets in [
            SchedulingTargets {
                blocks: value,
                ..baseline
            },
            SchedulingTargets {
                lookahead: value,
                ..baseline
            },
            SchedulingTargets {
                cpu_jobs: value,
                ..baseline
            },
            SchedulingTargets {
                disk_reads: value,
                ..baseline
            },
            SchedulingTargets {
                http_requests: value,
                ..baseline
            },
        ] {
            assert!(memory.set_scheduling_targets(targets).is_err());
        }
    }
    // A valid change in the same decision must not slip past a caller cap.
    assert!(
        memory
            .set_scheduling_targets(SchedulingTargets {
                lookahead: 1,
                http_requests: 2,
                ..baseline
            })
            .is_err()
    );
    memory.set_scheduling_targets(baseline).unwrap();
    assert_eq!(memory.scheduling_snapshot(), Some(original));
    assert_eq!(memory.metrics().unwrap().scheduling, None);
    memory.cancel("closed".into());
    assert_eq!(
        memory.set_scheduling_targets(baseline).unwrap_err(),
        "closed"
    );

    for other in [
        Memory::new(None, str::to_owned).unwrap(),
        Memory::bounded(8, str::to_owned).unwrap(),
    ] {
        other.enable_metrics();
        assert!(other.set_scheduling_targets(baseline).is_err());
        assert_eq!(other.scheduling_snapshot(), None);
        assert_eq!(other.metrics().unwrap().scheduling, None);
    }
}

#[test]
fn interleaved_cancellations_keep_exact_stage_demand_across_generations() {
    let memory = mobile(2);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let active = [
        run_immediate(b.request(0, edit(Stage::ReadAndHash, 1))).unwrap(),
        run_immediate(b.request(0, bulk(Stage::Http, 1))).unwrap(),
        run_immediate(b.request(0, edit(Stage::Http, 1))).unwrap(),
    ];
    let mut first = Vec::new();
    let mut second = Vec::new();
    for _ in 0..32 {
        first.push(a.request(0, bulk(Stage::ReadAndHash, 0)));
        second.push(b.request(0, edit(Stage::Cpu, 0)));
        first.push(a.request(0, bulk(Stage::Http, 0)));
        second.push(b.request(0, edit(Stage::Disk, 0)));
        second.push(b.request(0, edit(Stage::Http, 0)));
    }
    let queued = || memory.scheduling_snapshot().unwrap().queued;
    assert_eq!(
        queued(),
        ResourceUsage {
            cpu: 64,
            disk: 64,
            http: 64,
            bulk_http: 32
        }
    );
    a.invalidate();
    let pending = a.request(1, edit(Stage::ReadAndHash, 0));
    // Dropping old futures must leave the new ticket in place.
    for job in first {
        assert!(run_immediate(job).is_err());
    }
    assert_eq!(memory.metrics().unwrap().cancellations, 64);
    assert_eq!(
        queued(),
        ResourceUsage {
            cpu: 33,
            disk: 33,
            http: 32,
            bulk_http: 0
        }
    );
    drop(second.remove(1));
    assert_eq!(queued().disk, 32);
    b.close();
    drop(second);
    assert_eq!(memory.metrics().unwrap().cancellations, 160);
    assert_eq!(
        queued(),
        ResourceUsage {
            cpu: 1,
            disk: 1,
            ..Default::default()
        }
    );
    drop(active);
    drop(run_immediate(pending).unwrap());
    assert_eq!(queued(), ResourceUsage::default());
    idle(&memory);
}

#[test]
fn lowering_http_drains_only_http_and_keeps_the_protected_slot() {
    let memory = desktop();
    let queue = memory.stages().unwrap();
    let baseline = memory.scheduling_targets().unwrap();
    let mut uploads: Vec<_> = (0..3)
        .map(|_| run_immediate(queue.request(0, bulk(Stage::Http, 1))).unwrap())
        .collect();
    memory.enable_metrics();
    let smaller = SchedulingTargets {
        http_requests: 2,
        ..baseline
    };
    memory.set_scheduling_targets(smaller).unwrap();
    let upload = queue.request(0, bulk(Stage::Http, 1));
    let note = queue.request(0, edit(Stage::Http, 1));
    let pending = memory.scheduling_snapshot().unwrap();
    assert_eq!((pending.active.http, pending.active.bulk_http), (3, 3));
    assert_eq!((pending.queued.http, pending.queued.bulk_http), (2, 1));
    assert_eq!(memory.usage().reserved, (3 * MIB) as f64);
    drop(run_immediate(queue.request(0, bulk(Stage::ReadAndHash, 1))).unwrap());
    drop(run_immediate(memory.request_bulk(1)).unwrap());
    drop(uploads.pop());
    assert_eq!(memory.pending(), 2);
    drop(uploads.pop());
    drop(run_immediate(note).unwrap());
    assert_eq!(memory.pending(), 1);
    drop(uploads);
    drop(run_immediate(upload).unwrap());
    idle(&memory);
    let stats = memory.metrics().unwrap().scheduling.unwrap();
    assert_eq!(
        (stats.peak_http_requests, stats.peak_bulk_http_requests),
        (3, 3)
    );
    assert_eq!((stats.peak_cpu_jobs, stats.peak_disk_reads), (1, 1));
}

#[test]
fn shared_targets_wake_combined_work_only_after_both_permits_fit() {
    let memory = desktop();
    let peer = memory.clone();
    let queue = Rc::new(memory.stages().unwrap());
    let local = LocalStages::new(Some(&queue), || 0.);
    let baseline = memory.scheduling_targets().unwrap();
    assert_eq!(local.scan_width(100), 10);
    let small = SchedulingTargets {
        cpu_jobs: 1,
        disk_reads: 1,
        lookahead: 1,
        ..baseline
    };
    peer.set_scheduling_targets(small).unwrap();
    assert_eq!(local.scan_width(100), 2);
    let other = peer.stages().unwrap();
    let first = run_immediate(queue.request(0, bulk(Stage::ReadAndHash, 1))).unwrap();
    let second = other.request(0, bulk(Stage::ReadAndHash, 1));
    let demand = memory.scheduling_snapshot().unwrap();
    assert_eq!(demand.active, demand.queued);
    assert_eq!((demand.queued.cpu, demand.queued.disk), (1, 1));
    assert_eq!(memory.metrics(), None);
    memory.enable_metrics();
    let (next, ()) = run_ready(join(second, async {
        peer.set_scheduling_targets(SchedulingTargets {
            cpu_jobs: 2,
            ..small
        })
        .unwrap();
        assert_eq!(memory.pending(), 1);
        assert_eq!(local.scan_width(100), 2);
        peer.set_scheduling_targets(baseline).unwrap();
    }));
    assert_eq!(local.scan_width(100), 10);
    drop((next.unwrap(), first));
    idle(&memory);
    peer.enable_metrics();
    let stats = memory.metrics().unwrap().scheduling.unwrap();
    assert_eq!(
        (
            stats.peak_cpu_jobs,
            stats.peak_disk_reads,
            stats.target_changes
        ),
        (2, 2, 2)
    );
}

#[test]
fn shrinking_both_payload_windows_allows_continuations_and_preserves_bytes() {
    let memory = desktop();
    let queue = memory.stages().unwrap();
    let limits = memory.resource_limits().unwrap();
    let baseline = memory.scheduling_snapshot().unwrap().baseline;
    memory
        .set_scheduling_targets(SchedulingTargets {
            blocks: limits.max_blocks,
            ..baseline
        })
        .unwrap();
    let mut active = Vec::new();
    for work in [bulk(Stage::Disk, 1); 3]
        .into_iter()
        .chain([edit(Stage::Disk, 1); 4])
    {
        let job = run_immediate(queue.start(0, work, 0)).unwrap();
        run_immediate(job.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
        active.push(job);
    }
    memory.enable_metrics();
    memory
        .set_scheduling_targets(SchedulingTargets {
            blocks: 1,
            lookahead: 2,
            http_requests: 1,
            ..baseline
        })
        .unwrap();
    assert_eq!(memory.resource_limits(), Some(limits));
    assert_eq!(
        memory.bulk_capacity(),
        limits.bytes - limits.protected_bytes
    );
    assert_eq!(memory.usage().reserved, (7 * MIB) as f64);
    let mut bulk_next = Box::pin(queue.start(0, bulk(Stage::Disk, 1), 0));
    let mut note_next = Box::pin(queue.start(0, edit(Stage::Disk, 1), 0));
    assert!(bulk_next.as_mut().now_or_never().is_none());
    assert!(note_next.as_mut().now_or_never().is_none());
    for job in &active {
        run_immediate(job.stage(Stage::Http, async |_, _| Ok(()))).unwrap();
    }
    assert_eq!(memory.pending(), 2);
    drop(active);
    drop((
        run_immediate(bulk_next).unwrap(),
        run_immediate(note_next).unwrap(),
    ));
    idle(&memory);
    let stats = memory.metrics().unwrap().scheduling.unwrap();
    assert_eq!(
        (
            stats.peak_bulk_payloads,
            stats.peak_protected_payloads,
            stats.peak_waiting_payloads
        ),
        (3, 4, 2)
    );
}

#[test]
fn lookahead_changes_wake_producers_without_discarding_queued_payloads() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let baseline = memory.scheduling_targets().unwrap();
    let small = SchedulingTargets {
        lookahead: 1,
        ..baseline
    };
    let work = bulk(Stage::Disk, 1);
    let first = run_immediate(queue.start(0, work, 0)).unwrap();
    let offer = || peer.try_start(0, work, 0, async |_| Ok(())).unwrap();
    let a = offer().unwrap();
    let b = offer().unwrap();
    memory.set_scheduling_targets(small).unwrap();
    assert_eq!(queue.pipeline_usage().waiting, 2);
    assert!(offer().is_none());
    drop(b);
    assert!(offer().is_none());
    let (ready, ()) = run_ready(join(peer.wait_for_space(0, work, 0), async {
        memory.set_scheduling_targets(baseline).unwrap();
    }));
    ready.unwrap();
    let c = offer().unwrap();
    drop(first);
    run_immediate(a).unwrap();
    run_immediate(c).unwrap();
    idle(&memory);
}

#[test]
fn raising_a_target_cannot_bypass_an_exclusive_barrier_or_revive_cancelled_work() {
    let memory = desktop();
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let baseline = memory.scheduling_targets().unwrap();
    memory
        .set_scheduling_targets(SchedulingTargets {
            cpu_jobs: 1,
            ..baseline
        })
        .unwrap();
    let active = run_immediate(queue.request(0, bulk(Stage::Cpu, 1))).unwrap();
    let cancelled = peer.request(0, bulk(Stage::Cpu, 1));
    peer.invalidate();
    let whole = memory.request_whole_file(memory.bulk_capacity() + 1, Purpose::Other);
    let later = peer.request(1, bulk(Stage::Cpu, 1));
    memory.set_scheduling_targets(baseline).unwrap();
    assert!(run_immediate(cancelled).is_err());
    assert_eq!(memory.pending(), 2);
    drop(active);
    let whole = run_immediate(whole).unwrap();
    assert_eq!(memory.pending(), 1);
    drop(whole);
    drop(run_immediate(later).unwrap());
    idle(&memory);
}

#[test]
fn a_woken_session_can_reenter_and_revoke_an_unclaimed_grant() {
    use std::{
        cell::Cell,
        sync::Arc,
        task::{Context, Wake, Waker},
    };
    type PeerQueue = Rc<StageQueue<Vec<u8>, String>>;
    thread_local! {
        static PEER: Cell<Option<PeerQueue>> = const { Cell::new(None) };
    }
    struct Invalidate;
    impl Wake for Invalidate {
        fn wake(self: Arc<Self>) {
            PEER.take().unwrap().invalidate();
        }
    }
    let memory = mobile(2);
    let baseline = memory.scheduling_targets().unwrap();
    memory
        .set_scheduling_targets(SchedulingTargets {
            http_requests: 1,
            ..baseline
        })
        .unwrap();
    let queue = memory.stages().unwrap();
    let active = run_immediate(queue.request(0, bulk(Stage::Http, 1))).unwrap();
    let peer = Rc::new(memory.stages().unwrap());
    PEER.set(Some(peer.clone()));
    let mut note = Box::pin(peer.request(0, edit(Stage::Http, 1)));
    let waker = Waker::from(Arc::new(Invalidate));
    assert!(
        note.as_mut()
            .poll(&mut Context::from_waker(&waker))
            .is_pending()
    );
    memory.set_scheduling_targets(baseline).unwrap();
    assert!(run_immediate(note).is_err());
    assert_eq!(memory.scheduling_snapshot().unwrap().active.http, 1);
    drop(run_immediate(peer.request(1, edit(Stage::Http, 1))).unwrap());
    drop(active);
    idle(&memory);
}

#[test]
fn adaptive_feedback_rechecks_waiters_on_the_shared_ledger_and_preserves_local_targets() {
    for (start, lookahead, initial, blocks, after_backoff) in [
        (12, 24, 4, 4, 4),
        (27, 24, 4, 5, 4),
        (31, 24, 4, 8, 4),
        (12, 9, 4, 5, 4),
        // The probe reaches the manually chosen width. Backoff must preserve it.
        (27, 24, 5, 5, 5),
    ] {
        let memory = Memory::adaptive(
            ResourceProfile::Cli,
            None,
            Default::default(),
            Default::default(),
            str::to_owned,
        )
        .unwrap();
        let queue = memory.stages().unwrap();
        let peer = memory.clone();
        let baseline = memory.scheduling_targets().unwrap();
        let local = SchedulingTargets {
            cpu_jobs: 1,
            http_requests: start,
            blocks: initial,
            lookahead,
            ..baseline
        };
        memory.set_scheduling_targets(local).unwrap();
        memory.enable_metrics();
        let mut live: Vec<_> = (0..start)
            .map(|_| run_immediate(queue.request(0, edit(Stage::Http, 0))).unwrap())
            .collect();
        let waiting = queue.request(0, edit(Stage::Http, 0));
        for i in 0..8 {
            let started = 100. * i as f64;
            peer.http_completed(HttpSample {
                started,
                finished: started + 50.,
                bytes: 1024,
                note_ms: Some(50.),
            });
        }
        live.push(run_immediate(waiting).unwrap());
        assert_eq!(
            memory.scheduling_targets().unwrap(),
            SchedulingTargets {
                http_requests: start + 1,
                blocks,
                ..local
            }
        );
        peer.http_congested(800.);
        assert_eq!(
            memory.scheduling_targets().unwrap(),
            SchedulingTargets {
                http_requests: start.div_ceil(2),
                blocks: after_backoff,
                ..local
            }
        );
        assert_eq!(memory.scheduling_snapshot().unwrap().active.http, start + 1);
        drop(live);
        idle(&memory);
        assert_eq!(
            memory.metrics().unwrap().scheduling.unwrap().target_changes,
            2
        );
    }
}

#[test]
fn measured_scans_throttle_only_the_slow_resource_and_preserve_http() {
    for cpu in [true, false] {
        let memory = Memory::adaptive(
            ResourceProfile::ObsidianDesktop,
            None,
            ResourceLimits {
                cpu_jobs: 2,
                disk_reads: 2,
                ..Default::default()
            },
            Default::default(),
            str::to_owned,
        )
        .unwrap();
        memory
            .set_local_tuning(LocalTuning {
                cpu: true,
                disk: true,
                read_ahead: true,
            })
            .unwrap();
        assert!(!memory.planning_reads().adaptive);
        memory.enable_metrics();
        let queue = memory.stages().unwrap();
        let mut active: Vec<_> = (0..2)
            .map(|_| run_immediate(queue.request(0, edit(Stage::ReadAndHash, 1))).unwrap())
            .collect();
        let waiting = queue.request(0, edit(Stage::ReadAndHash, 1));
        let baseline = memory.scheduling_targets().unwrap();
        let peer = memory.clone();
        for i in 0..16 {
            let (read, digest) = if cpu { (1., 11.) } else { (11., 1.) };
            peer.scan_completed(10. * i as f64, 12. + 10. * i as f64, 42, read, digest);
        }
        let reduced = memory.scheduling_targets().unwrap();
        assert_eq!(reduced.cpu_jobs, if cpu { 1 } else { 2 });
        assert_eq!(reduced.disk_reads, if cpu { 2 } else { 1 });
        assert_eq!(memory.scheduling_snapshot().unwrap().active.cpu, 2);
        assert_eq!(memory.pending(), 1);
        drop(active.pop());
        memory.http_congested(165.);
        for i in 0..16 {
            peer.scan_completed(170. + 5. * i as f64, 172. + 5. * i as f64, 42, 1., 1.);
        }
        assert_eq!(
            memory.scheduling_targets().unwrap(),
            SchedulingTargets {
                http_requests: baseline.http_requests / 2,
                ..reduced
            }
        );
        for i in 0..16 {
            peer.scan_completed(801. + 5. * i as f64, 803. + 5. * i as f64, 42, 1., 1.);
        }
        assert_eq!(
            memory.scheduling_targets().unwrap(),
            SchedulingTargets {
                http_requests: baseline.http_requests / 2,
                ..baseline
            }
        );
        let local = memory.metrics().unwrap().local.unwrap();
        assert_eq!((local.scan_files, local.scan_bytes), (48, 48 * 42));
        assert_eq!(
            (local.cpu_changes, local.disk_changes),
            if cpu { (2, 0) } else { (0, 2) }
        );
        drop(active);
        drop(run_immediate(waiting).unwrap());
        idle(&memory);
    }
}

#[test]
fn tuning_respects_manual_caps_and_cancellation_and_needs_no_metrics() {
    let memory = desktop();
    let queue = memory.stages().unwrap();
    let baseline = memory.scheduling_targets().unwrap();
    memory
        .set_local_tuning(LocalTuning {
            cpu: true,
            disk: false,
            read_ahead: true,
        })
        .unwrap();
    assert!(!memory.planning_reads().adaptive);
    let active: Vec<_> = (0..2)
        .map(|_| run_immediate(queue.request(0, edit(Stage::ReadAndHash, 1))).unwrap())
        .collect();
    for i in 0..32 {
        memory.scan_completed(10. * i as f64, 60. + 10. * i as f64, 1, 30., 30.);
    }
    assert_eq!(memory.scheduling_targets(), Some(baseline));
    let waiting = queue.request(0, edit(Stage::ReadAndHash, 1));
    for i in 0..16 {
        memory.scan_completed(400. + 10. * i as f64, 460. + 10. * i as f64, 1, 30., 30.);
    }
    assert_eq!(
        memory.scheduling_targets(),
        Some(SchedulingTargets {
            cpu_jobs: 1,
            ..baseline
        })
    );
    memory
        .set_local_tuning(LocalTuning {
            cpu: true,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(memory.scheduling_targets().unwrap().cpu_jobs, 1);
    memory.set_local_tuning(Default::default()).unwrap();
    assert_eq!(memory.scheduling_targets(), Some(baseline));
    memory.cancel("done".into());
    assert!(memory.set_local_tuning(Default::default()).is_err());
    assert!(run_immediate(waiting).is_err());
    drop(active);
    assert_eq!(memory.metrics(), None);
    idle(&memory);
    let unscheduled = Memory::bounded(100, str::to_owned).unwrap();
    assert!(unscheduled.set_local_tuning(Default::default()).is_err());
}

#[test]
fn a_manual_disk_change_preserves_the_cpu_trial() {
    let memory = desktop();
    memory
        .set_local_tuning(LocalTuning {
            cpu: true,
            ..Default::default()
        })
        .unwrap();
    let queue = memory.stages().unwrap();
    let job = || queue.request(0, edit(Stage::Cpu, 1));
    let first = run_immediate(job()).unwrap();
    let second = run_immediate(job()).unwrap();
    let waiting = job();
    for i in 0..16 {
        let start = i as f64 * 10.;
        memory.local_completed(Stage::Cpu, start, start + 10.);
    }
    let trial = memory.scheduling_targets().unwrap();
    assert_eq!(trial.cpu_jobs, 1);
    drop(second);
    memory
        .set_scheduling_targets(SchedulingTargets {
            disk_reads: 1,
            ..trial
        })
        .unwrap();
    for i in 16..32 {
        let start = i as f64 * 10.;
        memory.local_completed(Stage::Cpu, start, start + 10.);
    }
    let recovered = memory.scheduling_targets().unwrap();
    assert_eq!((recovered.cpu_jobs, recovered.disk_reads), (2, 1));
    drop((first, run_immediate(waiting).unwrap()));
    idle(&memory);
}

#[test]
fn compact_batches_respect_mobile_width_and_server_limits() {
    for (profile, groups) in [
        (ResourceProfile::ObsidianMobile, 8),
        (ResourceProfile::ObsidianDesktop, 32),
    ] {
        let budget = Memory::for_sync(profile, Default::default(), str::to_owned).unwrap();
        let targets = budget.scheduling_targets().unwrap();
        let base = targets.file_window();
        assert_eq!(targets.batch_window(1), base);
        assert_eq!(targets.batch_window(256), base + groups * 100);
        assert_eq!(
            targets.batch_window(2),
            base + (targets.http_requests * 2 + 2) * 2
        );
        assert_eq!(
            budget.resource_limits().unwrap().wide_batches(),
            groups == 32
        );
    }
}

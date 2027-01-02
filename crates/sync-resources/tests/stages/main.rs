//! Drive admission without timers, sleeps or a platform event loop.
mod adaptive;
mod blocks;
mod exclusive;
mod fairness;
mod pipeline;
mod targets;
use futures_util::{
    FutureExt,
    future::join,
    stream::{FuturesUnordered, StreamExt},
};
use sync_platform::reply::Reply;
use sync_resources::memory::*;

#[track_caller]
fn run_immediate<T>(work: impl Future<Output = T>) -> T {
    work.now_or_never().expect("fixture unexpectedly suspended")
}

// Poll again only when the scheduler has woken us. A missing wake fails
// the test on the same turn instead of relying on an external timeout.
fn run_ready<T>(work: impl Future<Output = T>) -> T {
    use std::{
        pin::pin,
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        task::{Context, Poll, Wake, Waker},
    };
    struct Ready(AtomicBool);
    impl Wake for Ready {
        fn wake(self: Arc<Self>) {
            self.0.store(true, Ordering::Relaxed);
        }
    }
    let ready = Arc::new(Ready(AtomicBool::new(false)));
    let waker = Waker::from(ready.clone());
    let mut work = pin!(work);
    loop {
        if let Poll::Ready(value) = work.as_mut().poll(&mut Context::from_waker(&waker)) {
            return value;
        }
        assert!(ready.0.swap(false, Ordering::Relaxed), "no runnable tasks");
    }
}

type Memory = ByteBudget<Vec<u8>, String>;
type Queue = StageQueue<Vec<u8>, String>;
const MIB: u64 = 1024 * 1024;

fn desktop_caps() -> ResourceLimits {
    ResourceLimits {
        initial_blocks: 2,
        max_blocks: 3,
        lookahead: 8,
        cpu_jobs: 2,
        disk_reads: 2,
        http_requests: 4,
        ..Default::default()
    }
}

fn mobile(http_requests: u64) -> Memory {
    let budget = Memory::adaptive(
        ResourceProfile::ObsidianMobile,
        None,
        ResourceLimits {
            // Exercise contention with 56 MiB for bulk work and 8 MiB protected.
            bytes: 64 * MIB,
            http_requests,
            cpu_jobs: 1,
            disk_reads: 1,
            initial_blocks: 1,
            max_blocks: 1,
            lookahead: 2,
            ..Default::default()
        },
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    budget.enable_metrics();
    budget
}

fn bulk(stage: Stage, mib: u64) -> Work {
    Work {
        priority: Priority::Bulk,
        purpose: Purpose::Other,
        stage,
        bytes: mib * MIB,
    }
}

fn edit(stage: Stage, mib: u64) -> Work {
    Work {
        priority: Priority::Interactive,
        purpose: Purpose::Note,
        stage,
        bytes: mib * MIB,
    }
}

fn idle(memory: &Memory) {
    assert!(memory.is_idle());
    assert_eq!(
        memory.usage(),
        MemoryUsage {
            reserved: 0.,
            retained: 0.,
            cached: 0.,
            pending: 0
        }
    );
}

#[test]
fn a_stalled_put_leaves_room_for_a_note_then_wakes_the_next_attachment() {
    let memory = mobile(2);
    let uploads = memory.stages().unwrap();
    let notes = memory.stages().unwrap();
    let gate = Reply::default();
    let put = run_immediate(uploads.request(0, bulk(Stage::Http, 36))).unwrap();
    let next = uploads.request(0, bulk(Stage::Http, 36));
    let release = async {
        gate.wait().await;
        drop(put);
    };
    let note = async {
        let note = notes.request(0, edit(Stage::Http, 4)).await.unwrap();
        assert_eq!(memory.pending(), 1);
        assert_eq!(memory.usage().reserved, (40 * MIB) as f64);
        drop(note);
        gate.settle(());
    };
    let (second, _) = run_ready(join(next, join(release, note)));
    assert_eq!(memory.usage().reserved, (36 * MIB) as f64);
    drop(second.unwrap());
    idle(&memory);
    let metrics = memory.metrics().unwrap();
    assert_eq!(
        (metrics.grants, metrics.waits, metrics.peak_pending),
        (3, 1, 1)
    );
}

#[test]
fn purpose_and_size_protect_bytes_and_the_last_http_slot_even_from_p0() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let busy = run_immediate(queue.request(0, bulk(Stage::Http, 1))).unwrap();
    for work in [
        Work {
            priority: Priority::Interactive,
            ..bulk(Stage::Http, 1)
        },
        edit(Stage::Http, 9),
    ] {
        assert!(queue.request(0, work).now_or_never().is_none());
    }
    let fill = run_immediate(memory.request_bulk(55 * MIB)).unwrap();
    let raw = memory.request_bulk(1);
    let control = Work {
        purpose: Purpose::Control,
        priority: Priority::Background,
        ..edit(Stage::Http, 8)
    };
    let protected = run_immediate(queue.request(0, control)).unwrap();
    assert_eq!(memory.usage().reserved, (64 * MIB) as f64);
    assert_eq!(memory.pending(), 1);
    assert!(run_immediate(queue.request(0, bulk(Stage::Cpu, 57))).is_err());
    drop((raw, fill, busy, protected));
    idle(&memory);
}

#[test]
fn scan_results_can_use_spare_bytes_while_the_next_hash_waits_for_permits() {
    for (active, retained) in [(7, 4.), (8, 0.)] {
        let memory = mobile(1);
        let queue = memory.stages().unwrap();
        let cache = memory.create_cache(8).unwrap();
        let first = run_immediate(queue.request(0, edit(Stage::ReadAndHash, active))).unwrap();
        let next = queue.request(0, bulk(Stage::ReadAndHash, 56));
        assert_eq!(memory.pending(), 1);
        cache.put_owned("vault", "note", "hash", vec![1; 4]);
        assert_eq!(memory.usage().cached, retained);
        drop(first);
        let second = run_immediate(next).unwrap();
        assert_eq!(memory.usage().cached, retained);
        drop((second, cache));
        idle(&memory);
    }
}

#[test]
fn a_stage_acquires_all_resources_or_none_and_hands_bytes_to_the_next_stage() {
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let cache = memory.create_cache(8).unwrap();
    cache.put_owned("vault", "blob", "m", vec![1; 8]);
    let cpu = run_immediate(queue.request(0, edit(Stage::Cpu, 8))).unwrap();
    let read = queue.request(0, bulk(Stage::ReadAndHash, 56));
    assert_eq!(memory.usage().cached, 8.);
    assert_eq!(memory.usage().reserved, (8 * MIB) as f64);
    let disk = run_immediate(queue.request(0, bulk(Stage::Disk, 0))).unwrap();
    drop(cpu);
    let other_cpu = run_immediate(queue.request(0, edit(Stage::Cpu, 8))).unwrap();
    drop((disk, other_cpu));
    let StageGrant {
        reservation,
        permit,
    } = run_immediate(read).unwrap();
    assert_eq!(memory.usage().cached, 8.);
    let network = run_immediate(queue.request(0, edit(Stage::Http, 8))).unwrap();
    assert_eq!(memory.usage().cached, 0.);
    let next = queue.request(0, edit(Stage::ReadAndHash, 0));
    drop(permit);
    let sending = queue.request(0, bulk(Stage::Http, 0));
    let running = run_immediate(next).unwrap();
    assert_eq!(memory.pending(), 1);
    assert_eq!(memory.usage().reserved, (64 * MIB) as f64);
    drop(network);
    drop((run_immediate(sending).unwrap(), running, reservation));
    idle(&memory);
}

#[test]
fn overlapping_edits_cannot_keep_an_attachment_out_of_the_bulk_allowance() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let mut edits = (0..2)
        .map(|_| run_immediate(memory.request_bounded(8 * MIB)).unwrap())
        .collect::<Vec<_>>();
    let waiting = queue.request(0, bulk(Stage::Http, 56));
    for _ in 0..15 {
        let old = edits.remove(0);
        let next = run_immediate(queue.request(0, edit(Stage::Cpu, 8))).unwrap();
        drop(old);
        edits.push(next.reservation);
    }
    // The next edit must wait for the excess to drain. Permit-only stages
    // can always finish a payload already in memory.
    let later = queue.request(0, edit(Stage::Cpu, 8));
    assert_eq!(memory.pending(), 2);
    drop(run_immediate(queue.request(0, bulk(Stage::Disk, 0))).unwrap());
    drop(edits.pop());
    let active = run_immediate(waiting).unwrap();
    assert_eq!(memory.usage().reserved, (64 * MIB) as f64);
    drop(edits);
    let note = run_immediate(later).unwrap();
    drop((note, active));
    idle(&memory);
}

#[test]
fn one_http_slot_reselects_by_weight_and_fifo_even_with_reverse_poll_order() {
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let first = run_immediate(queue.request(0, bulk(Stage::Http, 1))).unwrap();
    let mut jobs = FuturesUnordered::new();
    use Priority::*;
    let classes = [
        Background,
        Bulk,
        Attachment,
        Note,
        Interactive,
        Interactive,
        Interactive,
        Interactive,
        Interactive,
        Interactive,
    ];
    let requests: Vec<_> = classes
        .iter()
        .enumerate()
        .map(|(id, &priority)| {
            let future = queue.request(
                0,
                Work {
                    priority,
                    ..edit(Stage::Http, 1)
                },
            );
            async move { (id, future.await.unwrap()) }
        })
        .collect();
    for request in requests.into_iter().rev() {
        jobs.push(request);
    }
    assert!(jobs.next().now_or_never().is_none());
    drop(first);
    let order = run_ready(async {
        let mut order = vec![];
        while let Some((id, grant)) = jobs.next().await {
            order.push(id);
            drop(grant);
        }
        order
    });
    assert_eq!(order, [4, 5, 6, 7, 8, 3, 2, 1, 0, 9]);
    idle(&memory);
}

#[test]
fn cancellation_revokes_unpolled_and_queued_jobs_but_keeps_a_live_worker_charged() {
    let memory = mobile(2);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let StageGrant {
        reservation,
        permit,
    } = run_immediate(a.request(0, bulk(Stage::Disk, 36))).unwrap();
    let late = permit.clone();
    reservation.release();
    drop((reservation, permit));
    let unclaimed = a.request(0, edit(Stage::Cpu, 4));
    let queued = a.request(0, bulk(Stage::Disk, 36));
    let peer = b.request(0, edit(Stage::Cpu, 4));
    let disk = b.request(0, bulk(Stage::Disk, 1));
    assert_eq!(memory.pending(), 3);
    let (cancelled, _) = run_ready(join(queued, async {
        a.invalidate();
    }));
    assert!(cancelled.is_err());
    assert!(run_immediate(unclaimed).is_err());
    assert_eq!(a.generation(), Some(1));
    assert!(run_immediate(a.request(0, edit(Stage::Cpu, 1))).is_err());
    drop(run_immediate(peer).unwrap());
    let next = run_immediate(a.request(1, edit(Stage::Cpu, 4))).unwrap();
    assert_eq!(memory.usage().reserved, (40 * MIB) as f64);
    assert_eq!(memory.pending(), 1);
    drop(late);
    drop(run_immediate(disk).unwrap());
    let waiter = a.request(1, edit(Stage::Cpu, 1));
    a.close();
    assert!(run_immediate(waiter).is_err());
    assert!(a.generation().is_none());
    drop(next);
    idle(&memory);
}

#[test]
fn dropped_futures_and_budget_shutdown_do_not_start_unclaimed_jobs() {
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let held = queue.request(0, edit(Stage::Http, 4));
    let waiting = queue.request(0, edit(Stage::Http, 4));
    assert_eq!(memory.pending(), 1);
    drop(waiting);
    assert_eq!(memory.pending(), 0);
    drop(held);
    idle(&memory);
    let active = run_immediate(queue.request(0, edit(Stage::Http, 4))).unwrap();
    let blocked = queue.request(0, edit(Stage::Http, 4));
    let unpolled = queue.request(0, edit(Stage::Cpu, 1));
    memory.cancel("closed".into());
    for result in [
        run_immediate(blocked),
        run_immediate(unpolled),
        run_immediate(queue.request(0, edit(Stage::Disk, 0))),
    ] {
        assert_eq!(result.err().as_deref(), Some("closed"));
    }
    assert_eq!(memory.usage().reserved, (4 * MIB) as f64);
    drop(active);
    idle(&memory);
    assert_eq!(memory.metrics().unwrap().cancellations, 2);
}

#[test]
fn desktop_limits_apply_across_sessions_and_return_on_last_permit_drop() {
    let memory = Memory::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        desktop_caps(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let pair = run_immediate(a.request(0, bulk(Stage::ReadAndHash, 1))).unwrap();
    let cpu = run_immediate(b.request(0, edit(Stage::Cpu, 1))).unwrap();
    let disk = run_immediate(b.request(0, edit(Stage::Disk, 1))).unwrap();
    let waiting = b.request(0, bulk(Stage::ReadAndHash, 1));
    let transfers = (0..3)
        .map(|_| run_immediate(a.request(0, bulk(Stage::Http, 1))).unwrap())
        .collect::<Vec<_>>();
    let put = b.request(0, bulk(Stage::Http, 1));
    let note = run_immediate(b.request(0, edit(Stage::Http, 1))).unwrap();
    let next = a.request(0, edit(Stage::Http, 1));
    assert_eq!(memory.pending(), 3);
    drop((cpu, note));
    drop(run_immediate(next).unwrap());
    assert_eq!(memory.pending(), 2);
    drop((disk, transfers));
    drop((
        run_immediate(waiting).unwrap(),
        run_immediate(put).unwrap(),
        pair,
    ));
    idle(&memory);
}

#[test]
fn cancelling_an_aged_bulk_waiter_immediately_restores_headroom() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let held = run_immediate(memory.request_bulk(36 * MIB)).unwrap();
    let waiting = queue.request(0, bulk(Stage::Http, 36));
    for _ in 0..15 {
        drop(run_immediate(queue.request(0, edit(Stage::Cpu, 1))).unwrap());
    }
    let next = queue.request(0, bulk(Stage::Disk, 1));
    assert_eq!(memory.pending(), 2);
    let (grant, ()) = run_ready(join(next, async { drop(waiting) }));
    drop((held, grant.unwrap()));
    idle(&memory);
}

#[test]
fn idle_includes_zero_byte_reservations_and_detached_stage_permits() {
    let memory = mobile(2);
    let hold = run_immediate(memory.request_bounded(0)).unwrap();
    assert!(!memory.is_idle());
    drop(hold);
    let queue = memory.stages().unwrap();
    for permit_first in [true, false] {
        let grant = run_immediate(queue.request(0, bulk(Stage::Http, 0))).unwrap();
        if permit_first {
            drop(grant.permit);
            assert!(!memory.is_idle());
            drop(grant.reservation);
        } else {
            drop(grant.reservation);
            assert!(!memory.is_idle());
            drop(grant.permit);
        }
        idle(&memory);
    }
}

#[test]
fn scan_bounds_outstanding_hashes_even_with_unlimited_host_workers() {
    let queue = std::rc::Rc::new(mobile(2).stages().unwrap());
    let stages = LocalStages::new(Some(&queue), || 0.);
    assert_eq!(stages.scan_width(1), 1);
    assert_eq!(stages.scan_width(usize::MAX), 3); // one reader and two waiting
    let legacy = LocalStages::<Vec<u8>, String>::new(None, || 0.);
    assert_eq!(legacy.scan_width(8), 8);
}

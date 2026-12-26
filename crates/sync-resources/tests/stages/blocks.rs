use super::*;
use std::{cell::Cell, future::pending};

fn budget() -> Memory {
    let memory = Memory::adaptive(
        ResourceProfile::ObsidianMobile,
        None,
        ResourceLimits {
            bytes: 64 * MIB,
            disk_reads: 1,
            cpu_jobs: 1,
            http_requests: 2,
            ..Default::default()
        },
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    memory.enable_metrics();
    memory
}

fn demand(memory: &Memory) -> (u64, u64) {
    let usage = memory.scheduling_snapshot().unwrap().transport;
    (usage.queued, usage.in_flight)
}

#[test]
fn read_the_next_block_during_a_put_without_borrowing_a_protected_permit() {
    let memory = budget();
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let head = run_immediate(a.start(0, bulk(Stage::Disk, 24), 4 * MIB)).unwrap();
    run_immediate(head.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
    let body = head.queue_transfer(4 * MIB).unwrap();
    let mut put = Box::pin(head.stage(Stage::Http, async |_, _| {
        pending::<Result<(), String>>().await
    }));
    assert!(put.as_mut().now_or_never().is_none());
    let child = head.try_block(24 * MIB, 4 * MIB).unwrap().unwrap();
    let slots = memory.scheduling_snapshot().unwrap().active;
    assert_eq!(
        slots,
        ResourceUsage {
            http: 1,
            bulk_http: 1,
            ..Default::default()
        }
    );
    assert_eq!(memory.usage().reserved, (56 * MIB) as f64);
    assert!(child.reservation().hold(24 * MIB + 1).is_err());
    let read = run_immediate(child.stage(Stage::Disk, async |grant, _| {
        grant.allocate(9, || Ok(vec![0u8; 9]))
    }))
    .unwrap();
    let next = child.queue_transfer(9).unwrap();
    assert_eq!(demand(&memory), (9, 4 * MIB));
    let note = run_immediate(b.request(0, edit(Stage::Http, 8))).unwrap();
    assert_eq!(memory.pending(), 0);
    drop(note);
    let control = run_immediate(head.control(Stage::Http)).unwrap();
    drop(control);
    let mut submit = Box::pin(child.stage(Stage::Http, async |_, _| {
        assert_eq!(demand(&memory), (0, 9));
        Ok(())
    }));
    assert!(submit.as_mut().now_or_never().is_none());
    assert_eq!(demand(&memory), (9, 4 * MIB));
    drop(put);
    assert_eq!(demand(&memory), (9 + 4 * MIB, 0));
    drop((body, head));
    run_immediate(submit).unwrap();
    assert_eq!(demand(&memory), (9, 0));
    drop((child, next));
    assert_eq!(memory.usage().reserved, (28 * MIB) as f64);
    drop(read);
    assert_eq!(demand(&memory), (0, 0));
    assert_eq!(a.pipeline_usage(), PipelineUsage::default());
    idle(&memory);
}

#[test]
fn speculative_blocks_decline_without_queueing_or_stealing_an_older_grant() {
    let memory = budget();
    let q = memory.stages().unwrap();
    let a = run_immediate(q.start(0, bulk(Stage::Disk, 40), 0)).unwrap();
    let original = memory.usage();
    assert!(a.try_block(u64::MAX, 1).is_err());
    assert!(a.try_block(0, 0).unwrap().is_none());
    assert!(a.try_block(16 * MIB, 1).unwrap().is_none());
    assert_eq!(memory.usage(), original);
    let waiting = memory.request_bulk(17 * MIB);
    assert_eq!(memory.pending(), 1);
    assert!(a.try_block(1, 0).unwrap().is_none());
    assert_eq!(memory.pending(), 1);
    drop(waiting);
    let child = a.try_block(1, 0).unwrap().unwrap();
    assert!(child.try_block(1, 0).unwrap().is_none());
    assert_eq!(memory.pending(), 0);
    let mut targets = memory.scheduling_targets().unwrap();
    targets.blocks = 1;
    memory.set_scheduling_targets(targets).unwrap();
    run_immediate(child.stage(Stage::Http, async |_, _| Ok(()))).unwrap();
    drop(child);
    assert!(a.try_block(1, 0).unwrap().is_none());
    drop(a);
    idle(&memory);
}

#[test]
fn children_cannot_join_an_exclusive_snapshot_or_a_protected_note() {
    let memory = budget();
    let q = memory.stages().unwrap();
    for work in [bulk(Stage::Disk, 100), edit(Stage::Disk, 1)] {
        let root = run_immediate(q.start_whole_file(0, work, 0)).unwrap();
        assert!(root.try_block(1, 0).unwrap().is_none());
        assert_eq!(memory.pending(), 0);
        drop(root);
        idle(&memory);
    }
}

#[test]
fn detached_transport_owns_its_bytes_and_permit_after_invalidation() {
    let memory = budget();
    let q = memory.stages().unwrap();
    let parent = run_immediate(q.start(0, bulk(Stage::Disk, 5), 0)).unwrap();
    let child = parent.try_block(20, 8).unwrap().unwrap();
    assert!(child.queue_transfer(29).is_err());
    assert!(child.queue_transfer(0).is_err());
    let body = child.queue_transfer(8).unwrap();
    assert!(child.queue_transfer(8).is_err());
    let retained = Cell::new(None);
    let mut flight = Box::pin(child.stage(Stage::Http, async |_, _| {
        retained.set(Some(Hold::current()));
        pending::<Result<(), String>>().await
    }));
    assert!(flight.as_mut().now_or_never().is_none());
    drop(flight);
    assert_eq!(demand(&memory), (0, 8));
    q.invalidate();
    assert!(parent.try_block(1, 0).is_err());
    assert!(run_immediate(child.stage(Stage::Cpu, async |_, _| Ok(()))).is_err());
    drop((body, child, parent));
    assert_eq!(demand(&memory), (0, 8));
    assert_eq!(memory.usage().reserved, 28.);
    assert_eq!(memory.scheduling_snapshot().unwrap().active.http, 1);
    drop(retained.take());
    assert_eq!(demand(&memory), (0, 0));
    idle(&memory);
}

#[test]
fn queued_transfer_stays_charged_across_a_retry_and_releases_on_error() {
    let memory = budget();
    let q = memory.stages().unwrap();
    let root = run_immediate(q.start(0, bulk(Stage::Http, 1), 1)).unwrap();
    let body = root.queue_transfer(1).unwrap();
    for attempt in 0..2 {
        let result = run_immediate(root.stage(Stage::Http, async |_, _| {
            assert_eq!(demand(&memory), (0, 1));
            if attempt == 0 {
                Err("lost reply".to_owned())
            } else {
                Ok(())
            }
        }));
        assert_eq!(result.is_err(), attempt == 0);
        assert_eq!(demand(&memory), (1, 0));
    }
    drop(body);
    assert_eq!(demand(&memory), (0, 0));
    let other = root.queue_transfer(2).unwrap();
    drop(root);
    assert!(!memory.is_idle());
    drop(other);
    idle(&memory);
}

#[test]
fn transfer_prices_follow_growth_and_explicit_release_stops_new_work() {
    let memory = budget();
    let q = memory.stages().unwrap();
    let parent = run_immediate(q.start(0, bulk(Stage::Disk, 5), 0)).unwrap();
    let block = parent.try_block(4, 0).unwrap().unwrap();
    assert!(block.reservation().try_grow_to(8).unwrap());
    assert!(block.queue_transfer(9).is_err());
    let transfer = block.queue_transfer(8).unwrap();
    block.reservation().clone().release();
    assert_eq!(demand(&memory), (8, 0));
    drop(transfer);
    assert!(block.queue_transfer(1).is_err());
    assert!(run_immediate(block.stage(Stage::Cpu, async |_, _| Ok(()))).is_err());
    drop(block);
    let detached = parent.reservation().hold(1).unwrap();
    parent.reservation().clone().release();
    assert!(parent.try_block(1, 0).is_err());
    assert!(parent.queue_transfer(1).is_err());
    assert!(run_immediate(parent.control(Stage::Http)).is_err());
    drop(parent);
    assert_eq!(memory.usage().reserved, (5 * MIB) as f64);
    drop(detached);
    idle(&memory);
}

#[test]
fn releasing_a_queued_payload_stops_the_stage_before_host_dispatch() {
    let memory = budget();
    let q = memory.stages().unwrap();
    let busy = run_immediate(q.request(0, edit(Stage::Cpu, 1))).unwrap();
    let root = run_immediate(q.start(0, bulk(Stage::Disk, 4), 0)).unwrap();
    run_immediate(root.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
    let mut work =
        Box::pin(root.stage::<()>(Stage::Cpu, async |_, _| panic!("released stage was run")));
    assert!(work.as_mut().now_or_never().is_none());
    root.reservation().release();
    drop(busy);
    assert!(run_immediate(work).is_err());
    drop(root);
    idle(&memory);
}

#[test]
fn immediate_handoff_competes_normally_when_another_stage_is_queued() {
    let memory = budget();
    let q = memory.stages().unwrap();
    let other = memory.stages().unwrap();
    let head = run_immediate(q.start(0, bulk(Stage::Disk, 4), 0)).unwrap();
    run_immediate(head.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
    let handoffs = || memory.metrics().unwrap().scheduling.unwrap().handoffs;
    assert_eq!(handoffs(), 0);
    run_immediate(head.stage(Stage::Cpu, async |_, _| Ok(()))).unwrap();
    assert_eq!(handoffs(), 1);
    let busy = run_immediate(other.request(0, bulk(Stage::Http, 0))).unwrap();
    let waiting = other.request(0, bulk(Stage::Http, 0));
    run_immediate(head.stage(Stage::Cpu, async |_, _| Ok(()))).unwrap();
    assert_eq!(handoffs(), 1);
    let mut network = Box::pin(head.stage(Stage::Http, async |_, _| Ok(())));
    assert!(network.as_mut().now_or_never().is_none());
    assert_eq!(memory.pending(), 2);
    assert_eq!(handoffs(), 1);
    drop(busy);
    // The stage from another session may go first. Either way both must
    // resolve through normal selection without any speculative grants.
    let (result, ()) = run_ready(join(network, async { drop(waiting.await.unwrap()) }));
    result.unwrap();
    assert_eq!(handoffs(), 1);
    run_immediate(head.stage(Stage::ReadAndHash, async |_, _| {
        let active = memory.scheduling_snapshot().unwrap().active;
        assert_eq!((active.cpu, active.disk), (1, 1));
        Ok(())
    }))
    .unwrap();
    assert_eq!(handoffs(), 2);
    drop(head);
    idle(&memory);
}

#[test]
fn stale_stage_events_record_cost_but_never_tune_or_advance_a_new_session() {
    let memory = budget();
    let q = memory.stages().unwrap();
    let event = Completion {
        stage: Stage::Http,
        queued: 5.,
        started: 9.,
        finished: 37.,
        outcome: StageOutcome::Congested,
    };
    let before = memory.scheduling_targets();
    q.invalidate();
    assert!(q.complete(0, event).is_err());
    assert_eq!(memory.scheduling_targets(), before);
    let timing = memory.metrics().unwrap().stage_timings.unwrap().http;
    assert_eq!(
        (timing.calls, timing.wait_ms, timing.service_ms),
        (1, 4., 28.)
    );
    q.complete(1, event).unwrap();
    assert!(memory.scheduling_targets().unwrap().http_requests < before.unwrap().http_requests);
    idle(&memory);
}

#[test]
fn a_retained_put_allows_status_but_holds_the_send_copy_until_cleanup() {
    let memory = Memory::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        desktop_caps(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let q = memory.stages().unwrap();
    let head = run_immediate(q.start(0, bulk(Stage::Http, 1), 8)).unwrap();
    let ticket = head.queue_transfer(8).unwrap();
    let previous = run_immediate(head.stage(Stage::Http, async |_, hold| Ok(hold))).unwrap();
    drop(ticket);
    run_immediate(head.stage(Stage::Http, async |_, _| {
        assert_eq!(demand(&memory), (0, 8));
        Ok(())
    }))
    .unwrap();
    let next = head.queue_transfer(6).unwrap();
    let mut send = Box::pin(head.stage(Stage::Http, async |_, _| {
        assert_eq!(demand(&memory), (0, 6));
        Ok(())
    }));
    assert!(send.as_mut().now_or_never().is_none());
    assert_eq!(demand(&memory), (6, 8));
    assert_eq!(memory.scheduling_snapshot().unwrap().active.http, 1);
    let (result, ()) = run_ready(join(send, async {
        drop(previous);
    }));
    result.unwrap();
    drop((next, head));
    idle(&memory);
}

#[test]
fn batch_demand_uses_one_header_and_keeps_the_entire_frame_on_detach() {
    let memory = budget();
    let queue = memory.stages().unwrap();
    let head = run_immediate(queue.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
    run_immediate(head.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
    let tail = head.try_block(4 * MIB, 0).unwrap().unwrap();
    assert!(head.batch_member(0, 6, Hold::default()).is_err());
    assert!(head.batch_member(u64::MAX, 6, Hold::default()).is_err());
    assert!(head.batch_member(MIB / 2, 6, Hold::default()).is_err());
    let mut jobs = [
        head.batch_member(128, 6, Hold::default()).unwrap(),
        tail.batch_member(MIB, 6, Hold::default()).unwrap(),
    ];
    assert_eq!(demand(&memory), (128 + MIB, 0));
    let frame = 128 + MIB + 6;
    let body = head.queue_batch(frame, &mut jobs).unwrap();
    assert_eq!(demand(&memory), (frame, 0));
    let host = run_immediate(head.stage(Stage::Http, async |_, hold| Ok(hold))).unwrap();
    drop((body, jobs, head, tail));
    assert_eq!(demand(&memory), (0, frame));
    assert_eq!(memory.scheduling_snapshot().unwrap().active.http, 1);
    assert_eq!(memory.usage().retained, (2 * (frame + 6)) as f64);
    drop(host);
    assert_eq!(demand(&memory), (0, 0));
    idle(&memory);
}

#[test]
fn mismatched_or_cancelled_offers_never_consume_another_batch() {
    let memory = budget();
    let other = budget();
    let queue = memory.stages().unwrap();
    let foreign = other.stages().unwrap();
    let peer = memory.stages().unwrap();
    let head = run_immediate(queue.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
    run_immediate(head.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
    let mut a = head.batch_member(10, 6, Hold::default()).unwrap();
    for different in [&foreign, &peer] {
        let other_head = run_immediate(different.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
        let mut b = other_head.batch_member(12, 6, Hold::default()).unwrap();
        assert!(head.queue_batch(28, [&mut a, &mut b]).is_err());
    }
    assert_eq!(demand(&memory), (10, 0));
    idle(&other);
    let mut b = head.batch_member(12, 6, Hold::default()).unwrap();
    assert!(head.queue_batch(29, [&mut a, &mut b]).is_err());
    assert_eq!(demand(&memory), (22, 0));
    drop((a, b, head));
    assert_eq!(demand(&memory), (0, 0));
    idle(&memory);
}

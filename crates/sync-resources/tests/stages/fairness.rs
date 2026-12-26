use super::*;

#[test]
fn an_aged_attachment_keeps_bulk_headroom_while_waiting_for_cpu() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let cpu = run_immediate(queue.request(0, edit(Stage::Cpu, 0))).unwrap();
    let attachment = queue.request(0, bulk(Stage::Cpu, 56));
    for _ in 0..15 {
        drop(run_immediate(queue.request(0, edit(Stage::Disk, 0))).unwrap());
    }

    // Alternating CPU and memory pressure must not perpetually deny both
    // resources to the attachment. The protected share stays usable.
    let later = queue.request(0, bulk(Stage::Disk, 1));
    let note = run_immediate(queue.request(0, edit(Stage::Http, 8))).unwrap();
    assert_eq!(memory.pending(), 2);
    drop(cpu);
    let active = run_immediate(attachment).unwrap();
    assert_eq!(memory.usage().reserved, (64 * MIB) as f64);
    drop(active);
    drop((run_immediate(later).unwrap(), note));
    idle(&memory);
}

#[test]
fn growth_cannot_turn_a_protected_note_into_an_oversized_bulk_job() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let note = run_immediate(queue.request(0, edit(Stage::Cpu, 1))).unwrap();
    assert!(note.reservation.try_grow_to(8 * MIB).unwrap());
    assert!(!matches!(note.reservation.try_grow_to(64 * MIB), Ok(true)));
    assert_eq!(memory.usage().reserved, (8 * MIB) as f64);
    drop(note);
    idle(&memory);
}

#[test]
fn dropping_the_last_stage_owner_reconsiders_bytes_and_permits_together() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let owner = run_immediate(queue.request(0, bulk(Stage::Cpu, 56))).unwrap();
    let first = queue.request(
        0,
        Work {
            priority: Priority::Interactive,
            ..bulk(Stage::Cpu, 56)
        },
    );
    let last = queue.request(
        0,
        Work {
            priority: Priority::Background,
            ..edit(Stage::Cpu, 8)
        },
    );
    assert_eq!(memory.pending(), 2);
    drop(owner);
    // Both fit at this completion. A transient view with the CPU free but
    // 56 MiB still charged would let the background job jump the queue.
    drop(run_immediate(first).unwrap());
    drop(run_immediate(last).unwrap());
    idle(&memory);
}

#[test]
fn an_aged_note_waiting_for_cpu_leaves_unrelated_network_work_runnable() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let cpu = run_immediate(queue.request(0, edit(Stage::Cpu, 0))).unwrap();
    let note = queue.request(0, edit(Stage::Cpu, 1));
    for _ in 0..15 {
        drop(run_immediate(queue.request(0, edit(Stage::Disk, 0))).unwrap());
    }
    let outgoing = run_immediate(queue.request(0, bulk(Stage::Http, 56))).unwrap();
    drop(cpu);
    drop((run_immediate(note).unwrap(), outgoing));
    idle(&memory);
}

#[test]
fn alternating_reads_and_hashes_yield_to_a_combined_stage() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let cpu = run_immediate(queue.request(0, edit(Stage::Cpu, 0))).unwrap();
    let pair = queue.request(0, bulk(Stage::ReadAndHash, 4));
    for _ in 0..15 {
        drop(run_immediate(queue.request(0, edit(Stage::Disk, 0))).unwrap());
    }
    let read = queue.request(0, edit(Stage::Disk, 1));
    assert_eq!(memory.pending(), 2);
    drop(cpu);
    drop(run_immediate(pair).unwrap());
    drop(run_immediate(read).unwrap());
    idle(&memory);
}

#[test]
fn competing_sessions_rotate_on_a_single_permit_and_skip_cancelled_peers() {
    let memory = mobile(1);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let c = memory.stages().unwrap();
    let busy = run_immediate(a.request(0, bulk(Stage::Http, 1))).unwrap();
    let mut jobs = FuturesUnordered::new();
    for (session, q) in [&a, &b, &c].into_iter().enumerate() {
        for slot in 0..12 {
            let grant = q.request(0, bulk(Stage::Http, 1));
            jobs.push(async move { (session, slot, grant.await) });
        }
    }
    assert!(jobs.next().now_or_never().is_none());
    assert_eq!(memory.pending(), 36);
    b.invalidate();
    drop(busy);
    let mut order = vec![];
    let mut cancelled = 0;
    run_ready(async {
        while let Some((session, slot, result)) = jobs.next().await {
            if session == 1 {
                assert!(result.is_err());
                cancelled += 1;
            } else {
                drop(result.unwrap());
                order.push((session, slot));
            }
        }
    });
    assert_eq!(cancelled, 12);
    let expected: Vec<_> = (0..12).flat_map(|i| [(2, i), (0, i)]).collect();
    assert_eq!(order, expected);
    idle(&memory);
}

#[test]
fn staggered_sessions_still_share_the_permit_after_aging() {
    let memory = mobile(1);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let busy = run_immediate(a.request(0, edit(Stage::Http, 0))).unwrap();
    let mut jobs = FuturesUnordered::new();
    for (session, q) in [&a, &b].into_iter().enumerate() {
        for slot in 0..40 {
            let grant = q.request(0, bulk(Stage::Http, 0));
            jobs.push(async move { (session, slot, grant.await.unwrap()) });
        }
        for _ in 0..if session == 0 { 1 } else { 15 } {
            drop(run_immediate(q.request(0, edit(Stage::Disk, 0))).unwrap());
        }
    }
    assert!(jobs.next().now_or_never().is_none());
    drop(busy);
    run_ready(async {
        for i in 0..80 {
            let (session, slot, grant) = jobs.next().await.unwrap();
            assert_eq!((session, slot), (i % 2, i / 2));
            drop(grant);
        }
    });
    idle(&memory);
}

#[test]
fn a_new_save_does_not_wait_for_an_entire_aged_backlog() {
    let memory = mobile(1);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let busy = run_immediate(a.request(0, bulk(Stage::Http, 0))).unwrap();
    let mut jobs = FuturesUnordered::new();
    for _ in 0..100 {
        jobs.push(a.request(0, bulk(Stage::Http, 0)));
    }
    drop(busy);
    for _ in 0..15 {
        drop(run_ready(jobs.next()).unwrap().unwrap());
    }
    let mut save = Box::pin(b.request(0, edit(Stage::Http, 1)));
    for _ in 0..4 {
        if let Some(grant) = save.as_mut().now_or_never() {
            drop(grant.unwrap());
            drop(jobs);
            idle(&memory);
            return;
        }
        drop(run_ready(jobs.next()).unwrap().unwrap());
    }
    panic!("save stuck behind an aged backlog");
}

#[test]
fn a_parked_save_gets_a_vacancy_before_an_aggressive_producer_can_refill() {
    let memory = mobile(1);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let busy = run_immediate(a.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
    let offer = || {
        a.try_start(0, bulk(Stage::Disk, 1), 0, async |_| Ok(()))
            .unwrap()
    };
    let first = offer().unwrap();
    let second = offer().unwrap();
    let mut save = Box::pin(b.start(0, edit(Stage::Disk, 1), 0));
    assert!(save.as_mut().now_or_never().is_none());
    assert_eq!(a.pipeline_usage().waiting, 2);
    drop(second);
    assert!(
        offer().is_none(),
        "refill stole the parked producer's vacancy"
    );
    assert!(save.as_mut().now_or_never().is_none());
    assert_eq!(a.pipeline_usage().waiting, 2);
    drop(busy);
    drop(run_immediate(save).unwrap());
    run_immediate(first).unwrap();
    idle(&memory);
}

#[test]
fn a_cancelled_producer_releases_its_turn_without_another_grant() {
    for invalidate in [false, true] {
        let memory = mobile(1);
        let owner = memory.stages().unwrap();
        let a = memory.stages().unwrap();
        let b = memory.stages().unwrap();
        let blocked = run_immediate(owner.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
        let offer = || {
            owner
                .try_start(0, bulk(Stage::Disk, 1), 0, async |_| Ok(()))
                .unwrap()
                .unwrap()
        };
        let one = offer();
        let two = offer();
        let mut first = Box::pin(a.start(0, edit(Stage::Disk, 1), 0));
        let mut next = Box::pin(b.start(0, edit(Stage::Disk, 1), 0));
        assert!(first.as_mut().now_or_never().is_none());
        assert!(next.as_mut().now_or_never().is_none());
        drop(two);
        assert!(next.as_mut().now_or_never().is_none());
        assert_eq!(memory.pending(), 1);
        if invalidate {
            a.invalidate();
        } else {
            drop(first);
        }
        assert!(next.as_mut().now_or_never().is_none());
        assert_eq!(memory.pending(), 2);
        drop(blocked);
        drop(run_immediate(next).unwrap());
        run_immediate(one).unwrap();
        idle(&memory);
    }
}

#[test]
fn an_immediate_refill_yields_to_a_parked_peer_but_preserves_unrelated_permits() {
    let memory = mobile(1);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let head = run_immediate(a.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
    run_immediate(head.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
    let bulk_offer = || {
        a.try_start(0, bulk(Stage::Disk, 1), 0, async |_| Ok(()))
            .unwrap()
            .unwrap()
    };
    let waiting = [bulk_offer(), bulk_offer()];
    let busy = run_immediate(a.start(0, edit(Stage::Disk, 1), 0)).unwrap();
    let mut save = Box::pin(b.start(0, edit(Stage::Disk, 1), 0));
    assert!(save.as_mut().now_or_never().is_none());
    drop(busy);
    let refill = a
        .try_start(0, edit(Stage::Disk, 1), 0, async |_| Ok(()))
        .unwrap();
    assert!(refill.is_none());
    let cpu = run_immediate(a.start(0, edit(Stage::Cpu, 1), 0)).unwrap();
    let note = run_immediate(save).unwrap();
    assert_eq!(memory.pending(), 2);
    drop((note, cpu, waiting, head));
    idle(&memory);
}

#[test]
fn a_large_parked_backlog_cannot_hide_a_new_save_from_an_opening() {
    let memory = mobile(1);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let busy = run_immediate(a.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
    let offer = || {
        a.try_start(0, bulk(Stage::Disk, 1), 0, async |_| Ok(()))
            .unwrap()
            .unwrap()
    };
    let first = offer();
    let second = offer();
    let mut rest = FuturesUnordered::new();
    for _ in 0..40 {
        rest.push(a.start(0, bulk(Stage::Disk, 1), 0));
    }
    assert!(rest.next().now_or_never().is_none());
    let mut save = Box::pin(b.start(0, edit(Stage::Disk, 1), 0));
    assert!(save.as_mut().now_or_never().is_none());
    drop(busy);
    assert!(rest.next().now_or_never().is_none());
    // The save gets the next actual disk grant, ahead of both the two
    // admitted descriptors and the forty payloads still at the producer.
    assert_eq!(memory.pending(), 2);
    let payload = run_immediate(save).unwrap();
    assert_eq!(memory.pending(), 2);
    drop(payload);
    run_immediate(first).unwrap();
    drop((rest, second));
    idle(&memory);
}

#[test]
fn a_queued_standalone_scan_yields_to_a_parked_save_and_wakes_after_cancellation() {
    for cancel in [false, true] {
        let memory = mobile(1);
        let a = memory.stages().unwrap();
        let b = memory.stages().unwrap();
        let head = run_immediate(a.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
        run_immediate(head.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
        let bulk_offer = || {
            a.try_start(0, bulk(Stage::Disk, 1), 0, async |_| Ok(()))
                .unwrap()
                .unwrap()
        };
        let waiting = [bulk_offer(), bulk_offer()];
        let busy = run_immediate(a.start(0, edit(Stage::Disk, 1), 0)).unwrap();
        let mut save = Box::pin(b.start(0, edit(Stage::Disk, 1), 0));
        assert!(save.as_mut().now_or_never().is_none());
        let mut scan = Box::pin(a.request(
            0,
            Work {
                priority: Priority::Background,
                ..bulk(Stage::Disk, 0)
            },
        ));
        drop(busy);
        assert!(
            scan.as_mut().now_or_never().is_none(),
            "scan stole the save permit"
        );
        let cpu = run_immediate(a.request(0, bulk(Stage::Cpu, 1))).unwrap();
        if cancel {
            drop(save);
        } else {
            drop(run_immediate(save).unwrap());
        }
        drop(run_immediate(scan).unwrap());
        drop((cpu, waiting, head));
        idle(&memory);
    }
}

#[test]
fn changing_priority_on_another_resource_wakes_the_new_disk_winner() {
    use std::{future::poll_fn, task::Poll};
    let memory = mobile(1);
    let a = memory.stages().unwrap();
    let b = memory.stages().unwrap();
    let head = run_immediate(a.start(0, bulk(Stage::Disk, 1), 0)).unwrap();
    run_immediate(head.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();
    let offer = || {
        a.try_start(0, bulk(Stage::Disk, 1), 0, async |_| Ok(()))
            .unwrap()
            .unwrap()
    };
    let waiting = [offer(), offer()];
    let cpu = || run_immediate(a.request(0, edit(Stage::Cpu, 0))).unwrap();
    for _ in 0..3 {
        drop(cpu());
    }
    let busy = run_immediate(a.request(0, edit(Stage::Disk, 0))).unwrap();
    let mut save = Box::pin(a.start(0, edit(Stage::Disk, 1), 0));
    let mut note = Box::pin(b.start(
        0,
        Work {
            priority: Priority::Note,
            ..edit(Stage::Disk, 1)
        },
        0,
    ));
    assert!(save.as_mut().now_or_never().is_none());
    assert!(note.as_mut().now_or_never().is_none());
    drop(busy);
    let mut held = None;
    let payload = run_ready(poll_fn(|cx| {
        if held.is_none() {
            assert!(note.as_mut().poll(cx).is_pending());
            // This fifth foreground grant changes the next disk winner
            // without releasing anything. Only a real wake polls it again.
            held = Some(cpu());
            assert!(save.as_mut().poll(cx).is_pending());
            return Poll::Pending;
        }
        note.as_mut().poll(cx)
    }))
    .unwrap();
    drop((payload, held, save, head, waiting));
    idle(&memory);
}

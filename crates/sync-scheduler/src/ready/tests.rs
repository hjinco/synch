use super::*;

#[derive(Clone, Copy)]
enum Lane {
    Normal,
    Bulk,
    Exclusive,
}
impl Class for Lane {
    fn bulk(self) -> bool {
        !matches!(self, Self::Normal)
    }
    fn exclusive(self) -> bool {
        matches!(self, Self::Exclusive)
    }
}

const AVAILABLE: Capacity = Capacity {
    permits: ResourceUsage {
        cpu: 1,
        disk: 1,
        http: 1,
        bulk_http: 1,
    },
    free: 120.,
    bulk_free: 100.,
    protected_free: 20.,
    idle: true,
    exclusive: false,
};

fn request(session: Session, priority: Priority, arrival: u64, slot: usize) -> Waiter<Lane, usize> {
    Waiter {
        slot,
        request: Descriptor {
            session,
            policy: if matches!(priority, Priority::Interactive | Priority::Note) {
                Lane::Normal
            } else {
                Lane::Bulk
            },
            work: Some(Work {
                stage: Stage::Http,
                bytes: 1,
                priority,
                purpose: Purpose::Other,
            }),
            bytes: 1.,
            kind: Kind::Payload,
            arrival,
        },
    }
}

fn take(policy: &mut Selector, queue: &mut Waiting<Lane, usize>) -> usize {
    let index = policy
        .grant(queue, &Producers::default(), AVAILABLE, |_| 1, |_, _| true)
        .unwrap();
    let job = queue.remove(index);
    policy.admitted(&job.request);
    job.slot
}

#[test]
fn three_sessions_rotate_in_fifo_order_even_when_the_entire_backlog_ages() {
    let mut policy = Selector::default();
    let mut queue = Waiting::default();
    for i in 0..3 {
        let session = policy.session().unwrap();
        for j in 0..40 {
            queue.push(request(session, Priority::Bulk, 0, j * 3 + i));
        }
    }
    for expected in 0..120 {
        assert_eq!(take(&mut policy, &mut queue), expected);
        assert_eq!(queue.demand().http, 119 - expected as u64);
    }
    assert!(queue.is_empty());
}

#[test]
fn foreground_bursts_are_bounded_even_after_aging_and_continuations_drain_first() {
    let mut policy = Selector::default();
    let mut queue = Waiting::default();
    let a = policy.session().unwrap();
    let b = policy.session().unwrap();
    for i in 0..50 {
        queue.push(request(a, Priority::Interactive, 0, i));
    }
    for i in 0..10 {
        queue.push(request(b, Priority::Background, 0, 50 + i));
    }
    let mut burst = 0;
    let mut background = 0;
    while background < 10 {
        if take(&mut policy, &mut queue) < 50 {
            burst += 1;
            assert!(burst <= MAX_INTERACTIVE);
        } else {
            background += 1;
            burst = 0;
        }
    }
    while !queue.is_empty() {
        take(&mut policy, &mut queue);
    }
    queue.push(request(a, Priority::Bulk, policy.clock(), 1));
    let mut next = request(a, Priority::Bulk, policy.clock(), 2);
    next.request.bytes = 0.;
    next.request.work.as_mut().unwrap().bytes = 0;
    next.request.kind = Kind::Continuation;
    queue.push(next);
    assert_eq!(take(&mut policy, &mut queue), 2);
    assert_eq!(take(&mut policy, &mut queue), 1);
}

#[test]
fn failed_offers_never_advance_the_clock_or_allow_progress_across_a_barrier() {
    let mut policy = Selector::default();
    let mut queue = Waiting::default();
    let a = policy.session().unwrap();
    let mut exclusive = request(a, Priority::Bulk, 0, 1);
    exclusive.request.policy = Lane::Exclusive;
    queue.push(exclusive);
    let mut candidate = request(a, Priority::Interactive, 0, 2);
    let busy = Capacity {
        idle: false,
        ..AVAILABLE
    };
    for _ in 0..100 {
        assert!(!policy.immediate(&queue, busy, |_| 1)(&candidate.request));
    }
    assert_eq!(policy.clock(), 0);
    assert_eq!(queue.len(), 1);
    candidate.request.kind = Kind::Continuation;
    candidate.request.bytes = 0.;
    candidate.request.work.as_mut().unwrap().bytes = 0;
    assert!(policy.immediate(&queue, busy, |_| 0)(&candidate.request));
    assert_eq!(take(&mut policy, &mut queue), 1);
    assert_eq!(policy.clock(), 1);
}

#[test]
fn a_saturated_stage_never_hides_an_independent_runnable_continuation() {
    let mut policy = Selector::default();
    let mut queue = Waiting::default();
    let a = policy.session().unwrap();
    queue.push(request(a, Priority::Interactive, 0, 1));
    let mut second = request(a, Priority::Bulk, 0, 2);
    second.request.kind = Kind::Continuation;
    second.request.bytes = 0.;
    second.request.work.as_mut().unwrap().bytes = 0;
    second.request.work.as_mut().unwrap().stage = Stage::Cpu;
    queue.push(second);
    let mut capacity = AVAILABLE;
    capacity.permits.http = 0;
    capacity.permits.bulk_http = 0;
    assert_eq!(
        policy.grant(&queue, &Producers::default(), capacity, |_| 1, |_, _| true),
        Some(1)
    );
    capacity.permits.cpu = 0;
    assert_eq!(
        policy.grant(&queue, &Producers::default(), capacity, |_| 1, |_, _| true),
        None
    );
    assert_eq!(
        queue.demand(),
        ResourceUsage {
            http: 1,
            cpu: 1,
            ..Default::default()
        }
    );
}

#[test]
fn parked_offers_reuse_one_scan_and_leave_the_queued_choice_intact() {
    use std::cell::Cell;
    let mut selector = Selector::default();
    let session = selector.session().unwrap();
    let mut waiting = Waiting::default();
    for i in 0..64 {
        waiting.push(request(session, Priority::Bulk, 0, i));
    }
    let mut producers = Producers::default();
    let offers: Vec<_> = (0..32)
        .map(|i| producers.park(request(session, Priority::Note, 0, i).request))
        .collect();
    let visits = Cell::new(0);
    let remaining = |w: &Descriptor<Lane>| {
        if w.policy.bulk() {
            visits.set(visits.get() + 1);
        }
        1
    };
    let immediate = selector.immediate(&waiting, AVAILABLE, remaining);
    assert!(offers.iter().all(|offer| immediate(offer)));
    assert_eq!(visits.get(), waiting.len());
    visits.set(0);
    assert_eq!(
        selector.grant(&waiting, &producers, AVAILABLE, remaining, |_, _| false),
        Some(0)
    );
    assert_eq!(visits.get(), waiting.len());
    assert_eq!(selector.clock(), 0);

    let mut busy = AVAILABLE;
    busy.permits.http = 0;
    visits.set(0);
    let immediate = selector.immediate(&waiting, busy, remaining);
    assert!(offers.iter().all(|offer| !immediate(offer)));
    assert_eq!(visits.get(), 0);
}

#[test]
fn a_barrier_past_the_last_runnable_waiter_still_blocks_new_offers() {
    let mut selector = Selector::default();
    let session = selector.session().unwrap();
    let mut waiting = Waiting::default();
    let mut exclusive = request(session, Priority::Bulk, 0, 2);
    exclusive.request.policy = Lane::Exclusive;
    waiting.push(request(session, Priority::Bulk, 0, 0));
    let mut blocked = request(session, Priority::Bulk, 0, 1);
    blocked.request.bytes = AVAILABLE.bulk_free + 1.;
    waiting.push(blocked);
    waiting.push(exclusive);
    selector.grants = ROUND;
    let mut capacity = AVAILABLE;
    capacity.idle = false;
    let mut producer = request(session, Priority::Interactive, 0, 3);
    let immediate = selector.immediate(&waiting, capacity, |_| 2);
    assert!(!immediate(&producer.request));
    producer.request.kind = Kind::Continuation;
    producer.request.bytes = 0.;
    assert!(immediate(&producer.request));
}

#[test]
fn indexed_continuations_match_full_scans_after_cancellation_and_rotation() {
    let mut selector = Selector {
        grants: 48,
        ..Default::default()
    };
    let mut indexed = Waiting::default();
    let mut full = Waiting::default();
    for queue in [&mut indexed, &mut full] {
        for i in 0..384 {
            let priority = [Priority::Note, Priority::Interactive, Priority::Bulk][i % 3];
            let mut w = request(Session((i % 5) as u64), priority, i as u64 / 8, i);
            w.request.work.as_mut().unwrap().stage =
                [Stage::Cpu, Stage::Http, Stage::ReadAndHash, Stage::Disk][i % 4];
            if i % 13 != 0 {
                w.request.kind = Kind::Continuation;
                w.request.bytes = 0.;
                w.request.work.as_mut().unwrap().bytes = 0;
            }
            queue.push(w);
        }
        // Remove a non-head and a head, then compact an interleaved session.
        queue.remove_slot(|slot| *slot == 181);
        queue.remove_slot(|slot| *slot == 1);
        queue.discard_released(|slot| slot % 5 == 2);
    }
    full.disable_index();
    assert!(indexed.indices(false).count() < indexed.len() / 2);
    let offer = request(Session(4), Priority::Interactive, 48, 500);
    let producers = Producers::default();
    while !indexed.is_empty() {
        let mut cap = AVAILABLE;
        cap.permits.cpu = u64::from(!selector.clock().is_multiple_of(3));
        let grant = |queue| selector.grant(queue, &producers, cap, |_| 2, |_, _| true);
        assert_eq!(grant(&indexed), grant(&full));
        let immediate = |queue| selector.immediate(queue, cap, |_| 2)(&offer.request);
        assert_eq!(immediate(&indexed), immediate(&full));
        let index = grant(&indexed).unwrap_or_else(|| {
            // Return the missing CPU permit and require forward progress.
            let next = |queue| {
                selector
                    .grant(queue, &producers, AVAILABLE, |_| 2, |_, _| true)
                    .unwrap()
            };
            assert_eq!(next(&indexed), next(&full));
            next(&indexed)
        });
        let a = indexed.remove(index);
        assert_eq!(a.slot, full.remove(index).slot);
        selector.admitted(&a.request);
    }
    assert_eq!(indexed.demand(), ResourceUsage::default());
}

#[test]
fn out_of_order_continuations_and_unique_work_fall_back_to_full_ranking() {
    let mut queue = Waiting::default();
    let push = |queue: &mut Waiting<_, _>, arrival, slot| {
        let mut next = request(Session(1), Priority::Note, arrival, slot);
        next.request.bytes = 0.;
        next.request.kind = Kind::Continuation;
        queue.push(next);
    };
    for i in 0..200 {
        push(&mut queue, 5, i);
    }
    assert_eq!(queue.indices(false).count(), 1);
    assert_eq!(queue.indices(true).count(), 200);
    push(&mut queue, 0, 200);
    let mut selector = Selector {
        grants: ROUND,
        ..Default::default()
    };
    assert_eq!(take(&mut selector, &mut queue), 200);
    assert_eq!(queue.drain().count(), 200);
    for i in 0..256 {
        queue.push(request(Session(1), Priority::Note, 1, i));
    }
    assert_eq!(queue.indices(false).count(), 256);
    assert_eq!(take(&mut selector, &mut queue), 0);
}

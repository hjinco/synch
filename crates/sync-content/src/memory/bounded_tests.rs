use super::*;
use futures_util::FutureExt;
use std::rc::Rc;

type Memory = ByteBudget<Vec<u8>, String>;

fn budget() -> Memory {
    Memory::bounded(10, str::to_owned).unwrap()
}

fn acquire(owner: &Memory, bytes: f64) -> ContentReservation<Vec<u8>, String> {
    owner.request(bytes).now_or_never().unwrap().unwrap()
}

#[test]
fn impossible_requests_never_enter_the_queue_or_evict_cache_entries() {
    assert!(Memory::bounded(1 << 53, str::to_owned).is_err());
    let owner = budget();
    let cache = owner.create_cache(10).unwrap();
    cache.put("vault", "a", "m", &vec![1; 6]);
    let held = acquire(&owner, 2.);
    let peer = acquire(&owner, 2.);
    let before = owner.usage();
    for bytes in [11., 1.5, -1., f64::INFINITY, f64::NAN] {
        assert!(owner.request(bytes).now_or_never().unwrap().is_err());
    }
    assert!(owner.exclusive().now_or_never().unwrap().is_err());
    assert!(held.try_grow_to(11).is_err());
    assert!(!held.try_grow_to(9).unwrap());
    assert!(held.retain(3.).is_err());
    assert_eq!(owner.usage(), before);
    assert_eq!(cache.get("vault", "a", "m"), Some(vec![1; 6]));
    peer.release();
    assert!(held.try_grow_to(9).unwrap());
    assert_eq!(owner.usage().cached, 0.);
}

#[test]
fn growth_reserves_capacity_before_allocating_and_charges_only_the_increment() {
    let owner = budget();
    let held = acquire(&owner, 2.);
    held.retain(2.).unwrap();
    let window = held
        .grow_or_restart(8, vec![1, 2])
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(window.buffers, Some(vec![1, 2]));
    let held = &window.reservation;
    assert!(held.try_grow_to(3).unwrap());
    assert_eq!(
        owner.usage(),
        MemoryUsage {
            reserved: 8.,
            retained: 2.,
            cached: 0.,
            pending: 0
        }
    );
    held.retain(6.).unwrap();
    assert!(held.retain(1.).is_err());
    assert_eq!(owner.usage().retained, 8.);
    let stale = held.clone();
    drop(window.buffers);
    held.release();
    assert!(stale.try_grow_to(1).is_err());
    assert_eq!(owner.usage().reserved, 0.);
    assert_eq!(owner.usage().retained, 0.);
}

#[test]
fn simultaneous_readers_release_buffers_before_queuing_for_a_larger_window() {
    let owner = budget();
    let first = acquire(&owner, 5.);
    let second = acquire(&owner, 5.);
    first.retain(5.).unwrap();
    second.retain(5.).unwrap();
    let buffer = Rc::new(vec![0; 5]);
    let weak = Rc::downgrade(&buffer);
    let mut a = Box::pin(first.grow_or_restart(10, buffer));
    assert!(a.as_mut().now_or_never().is_none());
    assert!(weak.upgrade().is_none());
    assert_eq!(
        owner.usage(),
        MemoryUsage {
            reserved: 5.,
            retained: 5.,
            cached: 0.,
            pending: 1
        }
    );
    // The second reader now has room to expand but must yield to the FIFO.
    let mut b = Box::pin(second.grow_or_restart(10, vec![0; 5]));
    assert!(b.as_mut().now_or_never().is_none());
    let granted = a.now_or_never().unwrap().unwrap();
    assert!(granted.buffers.is_none());
    assert_eq!(owner.usage().reserved, 10.);
    assert_eq!(owner.usage().retained, 0.);
    drop(granted);
    let next = b.now_or_never().unwrap().unwrap();
    assert!(next.buffers.is_none());
    next.reservation.retain(10.).unwrap();
    drop(next);
    assert_eq!(
        owner.usage(),
        MemoryUsage {
            reserved: 0.,
            retained: 0.,
            cached: 0.,
            pending: 0
        }
    );
}

#[test]
fn cancelling_a_restart_removes_the_waiter_and_preserves_other_grants() {
    let owner = budget();
    let peer = acquire(&owner, 5.);
    let held = acquire(&owner, 5.);
    let mut waiting = Box::pin(held.grow_or_restart(10, ()));
    assert!(waiting.as_mut().now_or_never().is_none());
    drop(waiting);
    assert_eq!(owner.pending(), 0);
    let next = acquire(&owner, 5.);
    let mut waiting = Box::pin(next.grow_or_restart(10, ()));
    assert!(waiting.as_mut().now_or_never().is_none());
    owner.cancel("closed".into());
    assert_eq!(
        waiting.now_or_never().unwrap().err().as_deref(),
        Some("closed")
    );
    assert_eq!(peer.try_grow_to(6).unwrap_err(), "closed");
    assert_eq!(owner.usage().reserved, 5.);
    drop(peer);
    assert_eq!(owner.usage().reserved, 0.);
}

#[test]
fn restarting_cannot_steal_capacity_from_another_holder_of_the_same_grant() {
    let owner = budget();
    let held = acquire(&owner, 5.);
    let other = held.clone();
    let peer = acquire(&owner, 5.);
    assert!(
        held.grow_or_restart(10, ())
            .now_or_never()
            .unwrap()
            .is_err()
    );
    assert_eq!(owner.usage().reserved, 10.);
    assert_eq!(owner.pending(), 0);
    other.retain(5.).unwrap();
    drop(peer);
    assert!(other.try_grow_to(10).unwrap());
}

#[test]
fn dropping_a_growth_future_or_result_discards_the_buffer_before_waking_readers() {
    struct Buffer(Memory);
    impl Drop for Buffer {
        fn drop(&mut self) {
            assert_eq!(self.0.usage().retained, 10.);
            assert_eq!(self.0.pending(), 1);
        }
    }
    for poll in [false, true] {
        let owner = budget();
        let grant = acquire(&owner, 10.);
        grant.retain(10.).unwrap();
        let peer = owner.request(10.);
        let growth = grant.grow_or_restart(10, Buffer(owner.clone()));
        if poll {
            drop(growth.now_or_never().unwrap().unwrap());
        } else {
            drop(growth);
        }
        assert_eq!(owner.usage().retained, 0.);
        assert_eq!(owner.pending(), 0);
        drop(peer.now_or_never().unwrap().unwrap());
    }
}

use super::*;
use futures_util::FutureExt;
use std::{
    cell::RefCell,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    task::{Context, Poll, Wake, Waker},
};

type Scope = (&'static str, &'static str);
type Memory = SharedBudget<Scope, Rc<u8>>;
const SCOPE: Scope = ("vault", "metadata");

fn memory() -> Memory {
    Rc::new(RefCell::new(Budget::new(10., Policy::LegacyV2).unwrap()))
}

fn acquire(b: &Memory, bytes: f64) -> Rc<Lease<Scope, Rc<u8>>> {
    Budget::request(b, bytes, Policy::LegacyV2)
        .unwrap()
        .now_or_never()
        .unwrap()
        .unwrap()
}

#[test]
fn oversized_waiter_blocks_smaller_requests_even_with_a_zero_byte_holder() {
    let b = memory();
    let held = acquire(&b, 0.);
    let large = Budget::request(&b, 11., Policy::LegacyV2).unwrap();
    let small = Budget::request(&b, 1., Policy::LegacyV2).unwrap();
    assert!(Budget::request(&b, f64::NAN, Policy::LegacyV2).is_err());
    assert_eq!(b.borrow().pending(), 2);
    held.release();
    let large = large.now_or_never().unwrap().unwrap();
    assert_eq!(b.borrow().reserved(), 11.);
    assert_eq!(b.borrow().pending(), 1);
    drop(large);
    let small = small.now_or_never().unwrap().unwrap();
    assert_eq!(b.borrow().reserved(), 1.);
    drop(small);
    assert_eq!(b.borrow().reserved(), 0.);
}

#[test]
fn release_wakes_the_fitting_prefix_and_disposal_cancels_only_waiters() {
    let b = memory();
    let held = acquire(&b, 10.);
    let requests: Vec<_> = (0..5)
        .map(|_| Budget::request(&b, 3., Policy::LegacyV2).unwrap())
        .collect();
    held.release();
    assert_eq!(b.borrow().pending(), 2);
    Budget::cancel_pending(&b);
    assert_eq!(b.borrow().reserved(), 9.);
    for (i, request) in requests.into_iter().enumerate() {
        assert_eq!(request.now_or_never().unwrap().is_some(), i < 3);
    }
    assert_eq!(b.borrow().reserved(), 0.);
}

#[derive(Default)]
struct Counter(AtomicUsize);
impl Wake for Counter {
    fn wake(self: Arc<Self>) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }
}

#[test]
fn dropping_the_head_wakes_a_fitting_waiter_and_dropping_its_grant_returns_bytes() {
    let b = memory();
    let held = acquire(&b, 5.);
    let large = Budget::request(&b, 11., Policy::LegacyV2).unwrap();
    let mut small = Box::pin(Budget::request(&b, 5., Policy::LegacyV2).unwrap());
    let wakes = Arc::new(Counter::default());
    let waker = Waker::from(wakes.clone());
    assert!(matches!(
        small.as_mut().poll(&mut Context::from_waker(&waker)),
        Poll::Pending
    ));
    drop(large);
    assert_eq!(wakes.0.load(Ordering::Relaxed), 1);
    assert_eq!(b.borrow().reserved(), 10.);
    drop(small);
    assert_eq!(b.borrow().reserved(), 5.);
    drop(held);
    assert_eq!(b.borrow().reserved(), 0.);
}

#[test]
fn clones_share_growth_and_release_once() {
    let b = memory();
    let held = acquire(&b, 5.);
    let other = held.clone();
    drop(held);
    other.retain(8.).unwrap();
    assert_eq!(b.borrow().reserved(), 8.);
    let stale = other.clone();
    other.release();
    assert!(stale.retain(1.).is_err());
    stale.release();
    assert_eq!(b.borrow().reserved(), 0.);
}

#[test]
fn retained_inputs_use_the_estimate_first_then_reclaim_idle_bytes_without_waiting() {
    let b = memory();
    let cache = b.borrow_mut().open_cache(8);
    b.borrow_mut()
        .cache(cache, "a".into(), SCOPE, &Rc::new(1), 4);
    let held = acquire(&b, 6.);
    held.retain(5.).unwrap();
    assert!(held.retain(0.5).is_err());
    assert!(held.retain(f64::NAN).is_err());
    assert_eq!(b.borrow().reserved(), 10.);
    held.retain(6.).unwrap();
    assert_eq!(b.borrow().reserved(), 11.);
    assert!(b.borrow().cached(cache, "a", &SCOPE).is_none());
    held.release();
}

#[test]
fn cache_matches_binding_vault_and_metadata_and_keeps_the_original_handle() {
    let b = memory();
    let a = b.borrow_mut().open_cache(8);
    let other = b.borrow_mut().open_cache(8);
    let bytes = Rc::new(1);
    b.borrow_mut().cache(a, "blob".into(), SCOPE, &bytes, 4);
    assert!(Rc::ptr_eq(
        b.borrow().cached(a, "blob", &SCOPE).unwrap(),
        &bytes
    ));
    assert!(b.borrow().cached(other, "blob", &SCOPE).is_none());
    assert!(
        b.borrow()
            .cached(a, "blob", &("other", "metadata"))
            .is_none()
    );
    assert!(
        b.borrow()
            .cached(a, "blob", &("vault", "changed"))
            .is_none()
    );
    b.borrow_mut().forget(a, "blob");
    b.borrow_mut().forget(a, "blob");
    assert_eq!(Rc::strong_count(&bytes), 1);
    assert_eq!(b.borrow().reserved(), 0.);
}

#[test]
fn closing_one_cache_preserves_the_other_until_exclusive_work_needs_the_budget() {
    let b = memory();
    let first = b.borrow_mut().open_cache(8);
    let second = b.borrow_mut().open_cache(8);
    for id in [first, second] {
        b.borrow_mut()
            .cache(id, "blob".into(), SCOPE, &Rc::new(1), 4);
    }
    assert_eq!(b.borrow().reserved(), 8.);
    b.borrow_mut().close_cache(first);
    assert_eq!(b.borrow().reserved(), 4.);
    assert!(b.borrow().cached(second, "blob", &SCOPE).is_some());
    let size = b.borrow().exclusive_size();
    let held = acquire(&b, size);
    assert!(b.borrow().cached(second, "blob", &SCOPE).is_none());
    assert_eq!(b.borrow().reserved(), size);
    drop(held);
    assert_eq!(b.borrow().reserved(), 0.);
}

#[test]
fn active_work_reclaims_only_the_oldest_required_entries_across_bindings() {
    let b = memory();
    let a = b.borrow_mut().open_cache(8);
    let other = b.borrow_mut().open_cache(8);
    b.borrow_mut()
        .cache(other, "blob".into(), SCOPE, &Rc::new(1), 5);
    b.borrow_mut()
        .cache(a, "blob".into(), SCOPE, &Rc::new(2), 5);
    let held = acquire(&b, 5.);
    assert!(b.borrow().cached(other, "blob", &SCOPE).is_none());
    assert!(b.borrow().cached(a, "blob", &SCOPE).is_some());
    assert_eq!(b.borrow().reserved(), 10.);
    let large = Budget::request(&b, 20., Policy::LegacyV2).unwrap();
    assert_eq!(b.borrow().reserved(), 5.);
    held.release();
    let large = large.now_or_never().unwrap().unwrap();
    large.release();
    assert_eq!(b.borrow().reserved(), 0.);
}

#[test]
fn replacement_obeys_both_limits_and_never_waits_or_resurrects_a_closed_cache() {
    let b = memory();
    let cache = b.borrow_mut().open_cache(6);
    b.borrow_mut()
        .cache(cache, "a".into(), SCOPE, &Rc::new(1), 3);
    b.borrow_mut()
        .cache(cache, "b".into(), SCOPE, &Rc::new(2), 4);
    assert!(b.borrow().cached(cache, "a", &SCOPE).is_none());
    assert_eq!(b.borrow().reserved(), 4.);
    b.borrow_mut()
        .cache(cache, "b".into(), SCOPE, &Rc::new(3), 7);
    assert_eq!(b.borrow().reserved(), 0.);
    let held = acquire(&b, 9.);
    b.borrow_mut()
        .cache(cache, "b".into(), SCOPE, &Rc::new(4), 2);
    assert_eq!(b.borrow().pending(), 0);
    assert_eq!(b.borrow().reserved(), 9.);
    let next = Budget::request(&b, 2., Policy::LegacyV2).unwrap();
    b.borrow_mut()
        .cache(cache, "b".into(), SCOPE, &Rc::new(5), 1);
    held.release();
    let next = next.now_or_never().unwrap().unwrap();
    assert_eq!(b.borrow().reserved(), 2.);
    next.release();
    b.borrow_mut().close_cache(cache);
    b.borrow_mut()
        .cache(cache, "b".into(), SCOPE, &Rc::new(6), 1);
    assert!(b.borrow().cached(cache, "b", &SCOPE).is_none());
}

#[test]
fn host_memory_share_rounds_down_and_stays_within_device_limits() {
    let mib = 1024. * 1024.;
    for (mobile, share, ceiling) in [(false, 201., 4096. * mib), (true, 100., 1024. * mib)] {
        assert_eq!(budget(Some(1009.), mobile), share);
        assert_eq!(budget(Some(1.), mobile), 1.);
        assert_eq!(budget(Some(32. * 1024. * mib), mobile), ceiling);
    }
}

#[test]
fn unknown_or_invalid_host_memory_uses_conservative_defaults() {
    for total in [
        None,
        Some(0.),
        Some(-1.),
        Some(f64::NAN),
        Some(f64::INFINITY),
        Some(f64::NEG_INFINITY),
    ] {
        assert_eq!(budget(total, false), 512. * 1024. * 1024.);
        assert_eq!(budget(total, true), 256. * 1024. * 1024.);
    }
}

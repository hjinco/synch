use super::*;
use std::rc::Rc;

type Memory = Budget<u8, (&'static str, &'static str), Rc<u8>>;
const SCOPE: (&str, &str) = ("vault", "metadata");

fn acquire(b: &mut Memory, bytes: f64) -> Reservation {
    let mut ready = b.acquire(bytes, 0).unwrap();
    assert_eq!(ready.len(), 1);
    ready.pop().unwrap().1
}

#[test]
fn oversized_waiter_blocks_smaller_requests_even_with_a_zero_byte_holder() {
    let mut b = Memory::new(10.).unwrap();
    let held = acquire(&mut b, 0.);
    assert!(b.acquire(11., 2).unwrap().is_empty());
    assert!(b.acquire(1., 3).unwrap().is_empty());
    assert!(b.acquire(f64::NAN, 4).is_err());
    assert_eq!(b.pending(), 2);
    let (id, large) = b.release(held).pop().unwrap();
    assert_eq!(id, 2);
    assert_eq!(b.reserved(), 11.);
    let (id, small) = b.release(large).pop().unwrap();
    assert_eq!(id, 3);
    assert!(b.release(small).is_empty());
    assert_eq!(b.reserved(), 0.);
}

#[test]
fn release_wakes_the_fitting_prefix_and_cancel_returns_only_waiters() {
    let mut b = Memory::new(10.).unwrap();
    let held = acquire(&mut b, 10.);
    for id in 1..=5 {
        assert!(b.acquire(3., id).unwrap().is_empty());
    }
    let ready = b.release(held);
    assert_eq!(
        ready.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
        [1, 2, 3]
    );
    assert_eq!(b.cancel(), [4, 5]);
    assert_eq!(b.reserved(), 9.);
    for (_, held) in ready {
        assert!(b.release(held).is_empty());
    }
    assert_eq!(b.reserved(), 0.);
}

#[test]
fn retained_inputs_use_the_estimate_first_then_reclaim_idle_bytes_without_waiting() {
    let mut b = Memory::new(10.).unwrap();
    let cache = b.open_cache(8);
    b.cache(cache, "a".into(), SCOPE, Rc::new(1), 4);
    let mut held = acquire(&mut b, 6.);
    b.retain(&mut held, 5.).unwrap();
    assert!(b.retain(&mut held, 0.5).is_err());
    assert!(b.retain(&mut held, f64::NAN).is_err());
    assert_eq!(b.reserved(), 10.);
    b.retain(&mut held, 6.).unwrap();
    assert_eq!(b.reserved(), 11.);
    assert!(b.cached(cache, "a", &SCOPE).is_none());
    assert!(b.release(held).is_empty());
}

#[test]
fn cache_matches_binding_vault_and_metadata_and_keeps_the_original_handle() {
    let mut b = Memory::new(10.).unwrap();
    let a = b.open_cache(8);
    let other = b.open_cache(8);
    let bytes = Rc::new(1);
    b.cache(a, "blob".into(), SCOPE, bytes.clone(), 4);
    assert!(Rc::ptr_eq(b.cached(a, "blob", &SCOPE).unwrap(), &bytes));
    assert!(b.cached(other, "blob", &SCOPE).is_none());
    assert!(b.cached(a, "blob", &("other", "metadata")).is_none());
    assert!(b.cached(a, "blob", &("vault", "changed")).is_none());
    b.forget(a, "blob");
    b.forget(a, "blob");
    assert_eq!(Rc::strong_count(&bytes), 1);
    assert_eq!(b.reserved(), 0.);
}

#[test]
fn active_work_reclaims_only_the_oldest_required_entries_across_bindings() {
    let mut b = Memory::new(10.).unwrap();
    let a = b.open_cache(8);
    let other = b.open_cache(8);
    b.cache(other, "blob".into(), SCOPE, Rc::new(1), 5);
    b.cache(a, "blob".into(), SCOPE, Rc::new(2), 5);
    let held = acquire(&mut b, 5.);
    assert!(b.cached(other, "blob", &SCOPE).is_none());
    assert!(b.cached(a, "blob", &SCOPE).is_some());
    assert_eq!(b.reserved(), 10.);
    assert!(b.acquire(20., 2).unwrap().is_empty());
    assert_eq!(b.reserved(), 5.);
    let large = b.release(held).pop().unwrap().1;
    assert!(b.release(large).is_empty());
    assert_eq!(b.reserved(), 0.);
}

#[test]
fn replacement_obeys_both_limits_and_never_waits_or_resurrects_a_closed_cache() {
    let mut b = Memory::new(10.).unwrap();
    let cache = b.open_cache(6);
    b.cache(cache, "a".into(), SCOPE, Rc::new(1), 3);
    b.cache(cache, "b".into(), SCOPE, Rc::new(2), 4);
    assert!(b.cached(cache, "a", &SCOPE).is_none());
    assert_eq!(b.reserved(), 4.);
    b.cache(cache, "b".into(), SCOPE, Rc::new(3), 7);
    assert_eq!(b.reserved(), 0.);
    let held = acquire(&mut b, 9.);
    b.cache(cache, "b".into(), SCOPE, Rc::new(4), 2);
    assert_eq!(b.pending(), 0);
    assert_eq!(b.reserved(), 9.);
    b.acquire(2., 2).unwrap();
    b.cache(cache, "b".into(), SCOPE, Rc::new(5), 1);
    let next = b.release(held).pop().unwrap().1;
    assert_eq!(b.reserved(), 2.);
    assert!(b.release(next).is_empty());
    b.close_cache(cache);
    b.cache(cache, "b".into(), SCOPE, Rc::new(6), 1);
    assert!(b.cached(cache, "b", &SCOPE).is_none());
}

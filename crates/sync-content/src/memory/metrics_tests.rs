use super::*;
use futures_util::FutureExt;

type Memory = ByteBudget<Vec<u8>, String>;

fn budgets() -> [Memory; 2] {
    [
        Memory::new(Some(10.), str::to_owned).unwrap(),
        Memory::bounded(10, str::to_owned).unwrap(),
    ]
}

fn acquire(budget: &Memory, bytes: f64) -> ContentReservation<Vec<u8>, String> {
    budget.request(bytes).now_or_never().unwrap().unwrap()
}

#[test]
fn enabling_midflight_seeds_current_peaks_without_replaying_events() {
    for budget in budgets() {
        let peer = budget.clone();
        let active = acquire(&budget, 7.);
        active.retain(5.).unwrap();
        let waiting = peer.request(6.);
        assert_eq!(budget.metrics(), None);
        peer.enable_metrics();
        let initial = AdmissionMetrics {
            peak_charged: 7.,
            peak_retained: 5.,
            peak_pending: 1,
            ..Default::default()
        };
        assert_eq!(budget.metrics(), Some(initial));
        drop(active);
        drop(waiting); // Already granted, even though the future was never polled.
        budget.enable_metrics();
        assert_eq!(
            peer.metrics(),
            Some(AdmissionMetrics {
                grants: 1,
                ..initial
            })
        );
        assert_eq!(budget.usage().reserved, 0.);
    }
}

#[test]
fn short_peaks_survive_release_and_count_shared_reservations_once() {
    for budget in budgets() {
        budget.enable_metrics();
        let before = budget.usage();
        let a = acquire(&budget, 3.);
        let b = acquire(&budget, 5.);
        let clone = a.clone();
        a.retain(1.).unwrap();
        clone.retain(2.).unwrap();
        b.retain(4.).unwrap();
        a.release();
        clone.release();
        drop(b);
        assert_eq!(budget.usage(), before);
        assert_eq!(
            budget.metrics(),
            Some(AdmissionMetrics {
                peak_charged: 8.,
                peak_retained: 7.,
                grants: 2,
                ..Default::default()
            })
        );
    }
}

#[test]
fn eviction_precedes_the_charge_and_cache_inserts_can_set_a_new_peak() {
    for budget in budgets() {
        let cache = budget.create_cache(6).unwrap();
        cache.put("v", "a", "m", &vec![1; 6]);
        budget.enable_metrics();
        assert_eq!(budget.metrics().unwrap().peak_charged, 6.);
        let active = acquire(&budget, 8.);
        assert_eq!(budget.metrics().unwrap().peak_charged, 8.);
        cache.put("v", "b", "m", &vec![2; 1]);
        assert_eq!(budget.metrics().unwrap().peak_charged, 9.);
        drop(active);
        cache.put("v", "c", "m", &vec![3; 6]); // Per-cache pressure.
        cache.put("v", "c", "m", &vec![4; 5]); // Explicit replacement.
        cache.forget("c");
        cache.put("v", "d", "m", &vec![5]);
        drop(cache);
        assert_eq!(budget.metrics().unwrap().evictions, 2);
    }
}

#[test]
fn partial_eviction_counts_surviving_cache_bytes_without_changing_admission() {
    for measured in [false, true] {
        for budget in budgets() {
            if measured {
                budget.enable_metrics();
            }
            let oldest = budget.create_cache(5).unwrap();
            let newest = budget.create_cache(5).unwrap();
            oldest.put("v", "a", "m", &vec![1; 4]);
            newest.put("v", "b", "m", &vec![2; 3]);
            let grant = acquire(&budget, 6.);
            assert_eq!(oldest.get("v", "a", "m"), None);
            assert_eq!(newest.get("v", "b", "m"), Some(vec![2; 3]));
            drop(grant);
            budget.cancel("closed".into());
            assert_eq!(budget.usage().cached, 0.);
            assert_eq!(
                budget.metrics(),
                measured.then_some(AdmissionMetrics {
                    peak_charged: 9.,
                    grants: 1,
                    evictions: 1,
                    ..Default::default()
                })
            );
        }
    }
}

#[test]
fn dropping_a_waiter_drains_the_queue_and_shutdown_counts_only_remaining_waiters() {
    for budget in budgets() {
        budget.enable_metrics();
        let active = acquire(&budget, 5.);
        let head = budget.request(6.);
        let mut next = Box::pin(budget.request(5.));
        for _ in 0..2 {
            assert!(next.as_mut().now_or_never().is_none());
        }
        drop(head);
        let granted = next.now_or_never().unwrap().unwrap();
        let waiter = budget.request(1.);
        let unpolled = budget.request(2.);
        budget.cancel("closed".into());
        budget.cancel("closed again".into());
        assert!(waiter.now_or_never().unwrap().is_err());
        drop(unpolled);
        drop((active, granted));
        assert!(budget.request(0.).now_or_never().unwrap().is_err());
        assert_eq!(
            budget.metrics(),
            Some(AdmissionMetrics {
                peak_charged: 10.,
                peak_pending: 2,
                grants: 2,
                waits: 4,
                cancellations: 3,
                ..Default::default()
            })
        );
    }
}

#[test]
fn bounded_growth_updates_the_peak_without_counting_another_grant() {
    let budget = Memory::bounded(10, str::to_owned).unwrap();
    budget.enable_metrics();
    let active = acquire(&budget, 2.);
    let cache = budget.create_cache(4).unwrap();
    cache.put("v", "a", "m", &vec![1; 4]);
    assert!(active.try_grow_to(9).unwrap());
    assert!(active.try_grow_to(11).is_err());
    assert!(active.retain(10.).is_err());
    assert!(budget.request(11.).now_or_never().unwrap().is_err());
    assert_eq!(
        budget.metrics(),
        Some(AdmissionMetrics {
            peak_charged: 9.,
            grants: 1,
            evictions: 1,
            ..Default::default()
        })
    );
}

#[test]
fn legacy_growth_counts_overages_after_reclaiming_cached_bytes() {
    let budget = Memory::new(Some(10.), str::to_owned).unwrap();
    budget.enable_metrics();
    let cache = budget.create_cache(6).unwrap();
    cache.put("v", "a", "m", &vec![1; 3]);
    cache.put("v", "b", "m", &vec![2; 3]);
    let active = acquire(&budget, 4.);
    active.retain(12.).unwrap();
    assert_eq!(
        budget.metrics(),
        Some(AdmissionMetrics {
            peak_charged: 12.,
            peak_legacy_overage: 2.,
            peak_retained: 12.,
            grants: 1,
            evictions: 2,
            ..Default::default()
        })
    );
}

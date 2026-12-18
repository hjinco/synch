use super::*;
use futures_util::FutureExt;

type Memory = ByteBudget<Vec<u8>, String>;

fn budget() -> Memory {
    let owner = Memory::bounded(10, str::to_owned).unwrap();
    owner.enable_metrics();
    owner
}

#[test]
fn host_holds_are_local_to_each_poll_and_survive_cancellation() {
    let owner = budget();
    let grant = owner.request_bulk(10).now_or_never().unwrap().unwrap();
    let outer = grant.hold(6).unwrap();
    let inner = grant.hold(4).unwrap();
    let mut late = None;
    let mut restored = None;
    let mut pending = Box::pin(outer.scope(async {
        assert!(
            inner
                .scope(async {
                    late = Some(Hold::current());
                    std::future::pending::<()>().await
                })
                .now_or_never()
                .is_none()
        );
        restored = Some(Hold::current());
        std::future::pending::<()>().await;
    }));
    assert!(pending.as_mut().now_or_never().is_none());
    let outside = Hold::current();
    drop(pending);
    drop((outer, inner));
    grant.release();
    assert_eq!(owner.usage().retained, 10.);
    drop(restored);
    assert_eq!(owner.usage().retained, 4.);
    drop(late);
    assert_eq!(owner.usage().reserved, 0.);
    drop(outside);
}

#[test]
fn capacity_and_copies_are_charged_until_each_owner_finishes() {
    let owner = budget();
    let grant = owner.request_bulk(10).now_or_never().unwrap().unwrap();
    let mut bytes = Vec::with_capacity(7);
    bytes.extend([1u8, 2, 3]);
    let source = grant.track(bytes).unwrap();
    assert_eq!(owner.usage().retained, 7.);
    let copy = grant.allocate(3, || Ok(source.to_vec())).unwrap();
    assert_eq!(owner.usage().retained, 10.);
    assert!(
        grant
            .allocate::<Vec<u8>>(1, || panic!("over budget"))
            .is_err()
    );
    drop(copy);
    assert_eq!(owner.usage().retained, 7.);
    let waiter = owner.request_bulk(10);
    let stale = grant.clone();
    grant.release();
    assert!(stale.hold(1).is_err());
    assert!(stale.try_grow_to(10).is_err());
    assert_eq!(owner.pending(), 1);
    assert_eq!(source.as_slice(), [1, 2, 3]);
    drop(source);
    assert_eq!(owner.usage().retained, 0.);
    drop(waiter.now_or_never().unwrap().unwrap());
    assert_eq!(owner.usage().reserved, 0.);
    assert_eq!(owner.metrics().unwrap().peak_retained, 10.);
}

#[test]
fn failed_allocation_returns_only_the_temporary_charge() {
    let owner = budget();
    let grant = owner.request_bulk(10).now_or_never().unwrap().unwrap();
    let _existing = grant.track(vec![0u8; 4]).unwrap();
    let failed = grant.allocate::<Vec<u8>>(6, || {
        assert_eq!(owner.usage().retained, 10.);
        Err("out of memory".into())
    });
    assert_eq!(failed.err().as_deref(), Some("out of memory"));
    assert!(
        grant
            .allocate(6, || Ok(Vec::<u8>::with_capacity(7)))
            .is_err()
    );
    assert_eq!(owner.usage().retained, 4.);
    let _replacement = grant.allocate(6, || Ok(vec![0u8; 6])).unwrap();
    assert_eq!(owner.usage().retained, 10.);
}

#[test]
fn transferring_to_a_worker_does_not_double_charge_or_release_on_shutdown() {
    let owner = budget();
    let grant = owner.request_bounded(10).now_or_never().unwrap().unwrap();
    let mut worker = None;
    let mut work = Box::pin(grant.allocate_async(10, async |hold| {
        worker = Some(hold);
        std::future::pending::<Result<Vec<u8>, String>>().await
    }));
    assert!(work.as_mut().now_or_never().is_none());
    let queued = owner.request_bounded(1);
    owner.cancel("closed".into());
    assert_eq!(
        queued.now_or_never().unwrap().err().as_deref(),
        Some("closed")
    );
    drop(work);
    grant.release();
    drop(grant);
    assert_eq!(owner.usage().retained, 10.);
    assert_eq!(owner.usage().reserved, 10.);
    assert_eq!(owner.metrics().unwrap().peak_retained, 10.);
    drop(worker);
    assert_eq!(owner.usage().retained, 0.);
    assert_eq!(owner.usage().reserved, 0.);
}

#[test]
fn cache_transfers_move_the_allocation_and_preserve_vault_scope() {
    let owner = budget();
    let cache = owner.create_cache(6).unwrap();
    let mut bytes = Vec::with_capacity(5);
    bytes.push(42);
    let address = bytes.as_ptr();
    cache.put_owned("v", "id", "m", bytes);
    assert_eq!(owner.usage().cached, 5.);
    assert!(cache.take("other", "id", "m").is_none());
    assert!(cache.take("v", "id", "old").is_none());
    let grant = owner.request_bulk(5).now_or_never().unwrap().unwrap();
    let bytes = grant.track(cache.take("v", "id", "m").unwrap()).unwrap();
    assert_eq!(address, bytes.as_ptr());
    assert_eq!(owner.usage().cached, 0.);
    assert_eq!(owner.usage().retained, 5.);
    let (bytes, hold) = bytes.into_parts();
    drop(hold);
    cache.put_owned("v", "id", "m", bytes);
    assert_eq!(owner.usage().retained, 0.);
    assert_eq!(owner.usage().cached, 5.);
    assert_eq!(owner.metrics().unwrap().evictions, 0);
    owner.cancel("closed".into());
    assert!(cache.take("v", "id", "m").is_none());
}

#[test]
fn cancelled_jobs_discard_late_results_before_unblocking_admission() {
    struct Late(Memory);
    impl Drop for Late {
        fn drop(&mut self) {
            assert_eq!(self.0.usage().retained, 10.);
            assert_eq!(self.0.pending(), 1);
        }
    }
    for poll in [false, true] {
        let owner = budget();
        let grant = owner.request_bulk(10).now_or_never().unwrap().unwrap();
        let mut detached = None;
        let mut ready = false;
        let late = std::future::poll_fn({
            let owner = owner.clone();
            move |_| {
                let result = if ready {
                    std::task::Poll::Ready(Late(owner.clone()))
                } else {
                    std::task::Poll::Pending
                };
                ready = true;
                result
            }
        });
        let mut job = Box::pin(
            grant
                .hold(10)
                .unwrap()
                .until(late, |task| detached = Some(task)),
        );
        if poll {
            assert!(job.as_mut().now_or_never().is_none());
        }
        drop(job);
        drop(grant);
        let next = owner.request_bulk(1);
        let mut cleanup = detached.unwrap();
        if !poll {
            assert!(cleanup.as_mut().now_or_never().is_none());
        }
        cleanup.now_or_never().unwrap();
        drop(next.now_or_never().unwrap().unwrap());
        assert_eq!(owner.usage().reserved, 0.);
    }
}

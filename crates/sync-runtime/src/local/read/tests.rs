use super::*;
use futures_util::FutureExt;

#[test]
fn rejected_reservation_never_reads_content() {
    let result = hash_listed(
        9_000_000.,
        async |_| Err::<(), _>("closed"),
        async |_| unreachable!(),
    )
    .now_or_never();
    assert_eq!(result, Some(Err("closed")));
}

#[test]
fn cancelling_a_pending_hash_drops_the_reservation() {
    use std::rc::Rc;
    let lease = Rc::new(());
    let mut work = Box::pin(hash_listed(
        9_000_000.,
        async |_| Ok::<_, ()>(lease.clone()),
        async |_| std::future::pending().await,
    ));
    assert!(work.as_mut().now_or_never().is_none());
    assert_eq!(Rc::strong_count(&lease), 2);
    drop(work);
    assert_eq!(Rc::strong_count(&lease), 1);
}

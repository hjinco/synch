use super::*;
use crate::test_support::run_ready;
use futures_util::{FutureExt, future::join_all};

type Pool = Collector<usize, usize, String>;
const LIMIT: Limit = Limit {
    coalesce_at: 8,
    max_active: usize::MAX,
    items: 3,
    bytes: 8,
};

#[test]
fn greedy_groups_respect_count_and_bytes_and_flush_the_tail() {
    let pool = Pool::default();
    let sent = RefCell::new(Vec::new());
    let jobs = [1, 1, 1, 7, 2, 5, 8]
        .into_iter()
        .enumerate()
        .map(|(id, cost)| {
            pool.run(
                id,
                cost,
                LIMIT,
                str::to_owned,
                std::future::ready(Ok(())),
                async |items| {
                    sent.borrow_mut().push(items.clone());
                    Ok(items.into_iter().map(Ok).collect())
                },
            )
        });
    assert_eq!(
        run_ready(join_all(jobs)),
        (0..7).map(Ok).collect::<Vec<_>>()
    );
    assert_eq!(
        *sent.borrow(),
        [vec![0, 1, 2], vec![3], vec![4, 5], vec![6]]
    );
    assert!(pool.ready.borrow().is_empty());
    assert_eq!(pool.active.get(), 0);
}

#[test]
fn a_cancelled_offer_is_removed_and_a_cancelled_sender_releases_every_waiter() {
    let pool = Pool::default();
    let stalled = |id| {
        pool.run(
            id,
            1,
            LIMIT,
            str::to_owned,
            std::future::ready(Ok(())),
            async |items| {
                assert_eq!(items, [2, 3]);
                std::future::pending().await
            },
        )
    };
    let mut first = Box::pin(stalled(1));
    let mut second = Box::pin(stalled(2));
    let mut third = Box::pin(stalled(3));
    for job in [&mut first, &mut second, &mut third] {
        assert!(job.as_mut().now_or_never().is_none());
    }
    drop(first);
    assert!(second.as_mut().now_or_never().is_none());
    assert!(second.as_mut().now_or_never().is_none());
    assert_eq!(pool.active.get(), 1);
    drop(second);
    assert_eq!(run_ready(third).unwrap_err(), "Batch interrupted");
    assert!(pool.ready.borrow().is_empty());
    assert_eq!(pool.active.get(), 0);
}

#[test]
fn a_short_group_never_waits_on_one_stalled_request() {
    let pool = Pool::default();
    let mut slow = Box::pin(pool.run(
        1,
        8,
        LIMIT,
        str::to_owned,
        std::future::ready(Ok(())),
        async |_| std::future::pending().await,
    ));
    for _ in 0..2 {
        assert!(slow.as_mut().now_or_never().is_none());
    }
    let response = pool.run(
        2,
        1,
        LIMIT,
        str::to_owned,
        std::future::ready(Ok(())),
        async |_| Ok(vec![Ok(2)]),
    );
    assert_eq!(run_ready(response), Ok(2));
    drop(slow);
    assert_eq!(pool.active.get(), 0);
}

#[test]
fn a_checked_commit_does_not_wait_for_earlier_responses() {
    let pool = Pool::default();
    let limit = Limit {
        coalesce_at: 0,
        ..LIMIT
    };
    let stalled = |id| {
        pool.run(
            id,
            1,
            limit,
            str::to_owned,
            std::future::ready(Ok(())),
            async |_| std::future::pending().await,
        )
    };
    let mut first = Box::pin(stalled(1));
    let mut second = Box::pin(stalled(2));
    for job in [&mut first, &mut second] {
        assert!(job.as_mut().now_or_never().is_none());
        assert!(job.as_mut().now_or_never().is_none());
    }
    assert_eq!(pool.active.get(), 2);
    let last = pool.run(
        3,
        1,
        limit,
        str::to_owned,
        std::future::ready(Ok(())),
        async |items| Ok(items.into_iter().map(Ok).collect()),
    );
    assert_eq!(run_ready(last), Ok(3));
    drop((first, second));
    assert_eq!(pool.active.get(), 0);
}

#[test]
fn cancelling_a_full_socket_request_unblocks_the_next_group() {
    let pool = Pool::default();
    let limit = Limit {
        max_active: 1,
        ..LIMIT
    };
    let mut first = Box::pin(pool.run(
        1,
        1,
        limit,
        str::to_owned,
        std::future::ready(Ok(())),
        async |_| std::future::pending().await,
    ));
    for _ in 0..2 {
        assert!(first.as_mut().now_or_never().is_none());
    }
    let mut tail = Box::pin(join_all((2..=4).map(|id| {
        pool.run(
            id,
            1,
            limit,
            str::to_owned,
            std::future::ready(Ok(())),
            async |items| {
                assert_eq!(items, [2, 3, 4]);
                Ok(items.into_iter().map(Ok).collect())
            },
        )
    })));
    for _ in 0..3 {
        assert!(tail.as_mut().now_or_never().is_none());
    }
    assert_eq!(pool.active.get(), 1);
    drop(first);
    assert_eq!(run_ready(tail), [Ok(2), Ok(3), Ok(4)]);
    assert_eq!(pool.active.get(), 0);
}

#[test]
fn the_final_partial_group_can_leave_while_two_requests_are_stalled() {
    let pool = Pool::default();
    let stalled = |id| {
        pool.run(
            id,
            8,
            LIMIT,
            str::to_owned,
            std::future::ready(Ok(())),
            async |_| std::future::pending().await,
        )
    };
    let mut first = Box::pin(stalled(1));
    let mut second = Box::pin(stalled(2));
    for job in [&mut first, &mut second] {
        for _ in 0..2 {
            assert!(job.as_mut().now_or_never().is_none());
        }
    }
    let mut tail = Box::pin(pool.run(
        3,
        1,
        LIMIT,
        str::to_owned,
        std::future::ready(Ok(())),
        async |items| Ok(items.into_iter().map(Ok).collect()),
    ));
    for _ in 0..2 {
        assert!(tail.as_mut().now_or_never().is_none());
    }
    assert_eq!(pool.waiting(), 3);
    pool.flush_tail();
    assert_eq!(run_ready(tail), Ok(3));
    drop((first, second));
    assert_eq!(pool.waiting(), 0);
}

#[test]
fn cancelled_host_turn_does_not_drop_a_later_journal_write() {
    let pool = Pool::default();
    let limit = Limit {
        max_active: 1,
        coalesce_at: 0,
        ..LIMIT
    };
    let mut leader = Box::pin(pool.run(
        1,
        1,
        limit,
        str::to_owned,
        std::future::pending(),
        async |_| panic!("cancelled leader sent a write"),
    ));
    assert!(leader.as_mut().now_or_never().is_none());
    let mut follower = Box::pin(pool.run(
        2,
        1,
        limit,
        str::to_owned,
        std::future::pending(),
        async |items| {
            assert_eq!(items, [2]);
            Ok(vec![Ok(2)])
        },
    ));
    assert!(follower.as_mut().now_or_never().is_none());
    drop(leader);
    assert_eq!(run_ready(follower), Ok(2));
    assert_eq!(pool.waiting(), 0);
}

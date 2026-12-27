use super::*;
use futures_util::FutureExt;
use std::cell::Cell;

fn keys(ids: &[&str], paths: &[&str]) -> Resources {
    Resources {
        entries: ids.iter().map(|s| s.to_string()).collect(),
        paths: paths.iter().map(|s| s.to_string()).collect(),
    }
}

fn lock(c: &Coordinator, r: &Resources) -> Guard {
    c.acquire(r).now_or_never().unwrap()
}

#[test]
fn polls_observe_overlapping_and_later_writes_including_custom_settings_directories() {
    let store = Coordinator::default();
    let a = store.watch_poll("Settings");
    drop(lock(
        &store,
        &keys(&["a"], &["note.md", "SettingsOther/app.json"]),
    ));
    assert!(!a.changed());
    let active = lock(&store, &keys(&["b"], &["Settings/app.json"]));
    let b = store.watch_poll("Settings");
    let c = store.watch_poll("Other");
    drop(active);
    assert!(a.changed() && b.changed());
    assert!(!c.changed());
    drop(lock(
        &store,
        &keys(&["c"], &["notes/file.md", "notes/.assets/file.md"]),
    ));
    assert!(c.changed());
}

#[test]
fn bindings_reserve_in_call_order_without_blocking_files_or_other_stores() {
    let store = Coordinator::default();
    let first = store.binding();
    let cancelled = store.binding();
    let mut next = Box::pin(store.binding());
    assert!(next.as_mut().now_or_never().is_none());
    drop(lock(&store, &keys(&["id"], &["note.md"])));
    drop(Coordinator::default().binding().now_or_never().unwrap());
    drop(cancelled);
    let active = first.now_or_never().unwrap();
    assert!(next.as_mut().now_or_never().is_none());
    drop(active);
    drop(next.now_or_never().unwrap());
    assert!(store.0.locks.borrow().queues.is_empty());
}

#[test]
fn overlapping_renames_queue_atomically_while_unrelated_work_runs() {
    let c = Coordinator::default();
    let first = lock(&c, &keys(&["a"], &["old", "new"]));
    let rename = keys(&["b"], &["new", "old", "old"]);
    let follow = keys(&["b"], &[]);
    let mut second = Box::pin(c.acquire(&rename));
    let mut third = Box::pin(c.acquire(&follow));
    assert!(second.as_mut().now_or_never().is_none());
    assert!(third.as_mut().now_or_never().is_none());
    drop(lock(&c, &keys(&["old"], &["a"])));
    drop(first);
    let second = second.now_or_never().unwrap();
    assert!(third.as_mut().now_or_never().is_none());
    drop(second);
    drop(third.now_or_never().unwrap());
    assert!(c.0.locks.borrow().queues.is_empty());
}

#[test]
fn releasing_both_names_wakes_independent_waiters_in_request_order() {
    use futures_util::{StreamExt, stream::FuturesUnordered};

    let c = Coordinator::default();
    let rename = keys(&["a", "b"], &["old", "new"]);
    let before = keys(&["b"], &["new"]);
    let after = keys(&["a"], &["old"]);
    for requests in [[&before, &after], [&after, &before]] {
        let guard = lock(&c, &rename);
        let mut waiting = FuturesUnordered::new();
        for request in requests {
            let store = &c;
            waiting.push(async move {
                let _lock = store.acquire(request).await;
                &request.entries[0]
            });
        }
        assert!(waiting.next().now_or_never().is_none());
        drop(guard);
        for request in requests {
            assert_eq!(
                waiting.next().now_or_never(),
                Some(Some(&request.entries[0]))
            );
        }
    }
}

#[test]
fn cancelling_a_waiter_releases_only_its_own_place_on_each_key() {
    let c = Coordinator::default();
    let a = keys(&["a"], &[]);
    let b = keys(&["b"], &[]);
    let both = keys(&["a", "b"], &[]);
    let first = lock(&c, &a);
    let mut waiting = Box::pin(c.acquire(&both));
    assert!(waiting.as_mut().now_or_never().is_none());
    let mut next = Box::pin(c.acquire(&b));
    assert!(next.as_mut().now_or_never().is_none());
    drop(waiting);
    drop(next.now_or_never().unwrap());
    assert!(c.acquire(&a).now_or_never().is_none());
    drop(first);
    assert!(c.0.locks.borrow().queues.is_empty());
}

#[test]
fn upload_claims_track_only_their_entry_and_path_until_reacquired_or_dropped() {
    let store = Coordinator::default();
    let file = keys(&["a"], &["note.md"]);
    let first = lock(&store, &file).release_for_upload();
    drop(lock(&store, &keys(&["b"], &["other.md"])));
    assert!(first.current());
    assert!(store.0.locks.borrow().watches.is_empty());
    let (guard, unchanged) = first.reacquire().now_or_never().unwrap();
    assert!(unchanged);
    let second = guard.release_for_upload();
    let edit = lock(&store, &keys(&["a"], &[]));
    let mut waiting = Box::pin(second.reacquire());
    assert!(waiting.as_mut().now_or_never().is_none());
    drop(edit);
    let (guard, unchanged) = waiting.now_or_never().unwrap();
    assert!(!unchanged);
    let stale = guard.release_for_upload();
    let replacement = lock(&store, &keys(&["b"], &["note.md"])).release_for_upload();
    assert!(!stale.current());
    drop(stale);
    assert!(replacement.current());
    drop(replacement);
    assert!(store.0.locks.borrow().upload_claims.is_empty());
}

#[test]
fn watches_include_active_writes_and_reject_only_related_keys() {
    let c = Coordinator::default();
    let r = keys(&["a"], &["note"]);
    let before = c.watch();
    let writing = lock(&c, &r);
    let during = c.watch();
    drop(writing);
    for (watch, other) in [(before, "b"), (during, "c")] {
        assert!(watch.acquire(&r).now_or_never().unwrap().is_none());
        drop(
            watch
                .acquire(&keys(&[], &[other]))
                .now_or_never()
                .unwrap()
                .unwrap(),
        );
    }
    assert!(c.watch().current(&r));
}

#[test]
fn rejected_preparation_does_not_invalidate_a_fresh_watch() {
    let store = Coordinator::default();
    let file = keys(&["a"], &["note.md"]);
    let prepared = store.watch();
    drop(lock(&store, &file));
    let fresh = store.watch();
    let other = Coordinator::default().watch();
    for stale in [&prepared, &other] {
        assert!(
            fresh
                .acquire_with(&file, Some(stale))
                .now_or_never()
                .unwrap()
                .is_none()
        );
        assert!(fresh.current(&file));
        assert!(store.0.locks.borrow().queues.is_empty());
    }
    let _guard = fresh.acquire(&file).now_or_never().unwrap().unwrap();
    assert!(!fresh.current(&file));
}

#[test]
fn delete_dispatch_observes_unpolled_requests_without_invalidating_cancelled_work() {
    let c = Coordinator::default();
    let watch = c.watch();
    let r = keys(&[], &["note"]);
    let pending = c.request(r.clone(), None);
    assert!(!watch.can_dispatch(&r));
    assert!(watch.can_dispatch(&keys(&[], &["other"])));
    assert!(Coordinator::default().watch().can_dispatch(&r));
    drop(pending);
    assert!(watch.can_dispatch(&r));
    drop(lock(&c, &r));
    assert!(!watch.can_dispatch(&r));
}

#[derive(Default)]
struct MovingStore {
    state: Coordinator,
    reads: Cell<usize>,
    moves: usize,
}
impl Store for MovingStore {
    type Error = &'static str;
    async fn owner(&self, path: &str) -> Result<Option<String>, Self::Error> {
        let n = self.reads.get();
        self.reads.set(n + 1);
        if n < self.moves {
            drop(lock(&self.state, &keys(&[], &[path])));
        }
        Ok(Some(format!("owner{n}")))
    }
    async fn path(&self, id: &str) -> Result<Option<String>, Self::Error> {
        Ok(Some(format!("{id}.md")))
    }
    fn stale(&self) -> Self::Error {
        "stale"
    }
    fn changed(&self, e: &Self::Error) -> bool {
        *e == "stale"
    }
}

#[test]
fn discovery_retries_with_the_new_owner_and_its_current_path() {
    let s = MovingStore {
        moves: 1,
        ..Default::default()
    };
    let request = s.state.request(keys(&[], &["note", "note"]), None);
    let _guard = request.resolve(&s).now_or_never().unwrap().unwrap();
    assert_eq!(s.reads.get(), 2);
    assert_eq!(
        _guard.keys,
        keys(&["owner1"], &["note", "owner1.md"]).keys()
    );
}

#[test]
fn stale_preparation_returns_immediately_and_continuous_edits_have_a_bound() {
    for prepared in [true, false] {
        let s = MovingStore {
            moves: 10,
            ..Default::default()
        };
        let watch = prepared.then(|| s.state.watch());
        let request = s.state.request(keys(&[], &["note"]), watch.as_ref());
        assert_eq!(
            request.resolve(&s).now_or_never().unwrap().err(),
            Some("stale")
        );
        assert_eq!(s.reads.get(), if prepared { 1 } else { 3 });
        assert!(s.state.0.locks.borrow().queues.is_empty());
    }
}

#[test]
fn a_cancelled_or_superseded_scan_cannot_clear_another_receipt() {
    let state = Coordinator::default();
    state.request_rescan();
    let cancelled = state.rescan_if_needed(async || std::future::pending::<Result<(), ()>>().await);
    assert!(cancelled.now_or_never().is_none());
    let another = state.rescan_if_needed(async || {
        state.request_rescan();
        Ok::<_, ()>(())
    });
    assert_eq!(another.now_or_never(), Some(Ok(true)));
    let retry = || {
        state
            .rescan_if_needed(async || Ok::<_, ()>(()))
            .now_or_never()
    };
    assert_eq!(retry(), Some(Ok(true)));
    assert_eq!(retry(), Some(Ok(false)));
}

#[test]
fn a_deferred_move_wakes_once_after_its_owner_is_released() {
    for timing in ["before", "during", "after"] {
        let state = Coordinator::default();
        let scan = || {
            state
                .rescan_if_needed(async || Ok::<_, ()>(()))
                .now_or_never()
                .unwrap()
                .unwrap()
        };
        let watch = state.watch();
        let owner = keys(&["original"], &["file.md"]);
        if timing == "before" {
            watch.defer_move("original", "final.md", "saved");
        }
        drop(lock(&state, &keys(&["unrelated"], &["other.md"])));
        let guard = lock(&state, &owner);
        if timing == "during" {
            watch.defer_move("original", "final.md", "saved");
        }
        assert!(!scan());
        drop(guard);
        if timing == "after" {
            watch.defer_move("original", "final.md", "saved");
        }
        assert!(state.awaiting_scan("final.md", "saved"));
        assert!(!state.awaiting_scan("other.md", "saved"));
        assert!(!state.awaiting_scan("final.md", "changed"));
        assert!(scan());
        assert!(!state.awaiting_scan("final.md", "saved"));
        drop(lock(&state, &owner));
        assert!(!scan());
    }
}

#[test]
fn all_sources_wait_for_the_same_occupant_after_journal_restore() {
    use sync_vault_store::{MoveDestination, ObservedMove};

    let observed = |id: &str, path: &str, occupant: &str| ObservedMove {
        entry: id.into(),
        source: format!("{id}.md"),
        hash: id.into(),
        target: Some(MoveDestination {
            path: path.into(),
            hash: id.into(),
            occupant: Some(occupant.into()),
        }),
    };
    let vault = "00000000-0000-4000-8000-000000000001".parse().unwrap();
    for order in [["a", "b"], ["b", "a"]] {
        let state = Coordinator::default();
        let mut moves = order.map(|id| observed(id, "dest.md", "owner")).to_vec();
        moves.push(observed("c", "other.md", "owner"));
        moves.push(observed("d", "dest.md", "other"));
        state.restore_moves(vault, moves);
        let watch = state.watch();
        let scan = state.rescan_if_needed(async || {
            assert_eq!(watch.wait_for_occupant("owner", "dest.md"), ["a", "b"]);
            Ok::<_, ()>(())
        });
        assert_eq!(scan.now_or_never(), Some(Ok(true)));
        for id in ["a", "b", "c", "d"] {
            assert_eq!(
                state.is_move_source(id, &format!("{id}.md")),
                matches!(id, "a" | "b")
            );
        }
        let rescan = || {
            state
                .rescan_if_needed(async || Ok::<_, ()>(()))
                .now_or_never()
        };
        assert_eq!(rescan(), Some(Ok(false)));
        drop(lock(&state, &keys(&["owner"], &[])));
        assert!(state.awaiting_scan("dest.md", "a"));
        assert!(state.awaiting_scan("dest.md", "b"));
        assert_eq!(rescan(), Some(Ok(true)));
        assert!(!state.awaiting_scan("dest.md", "a"));
        assert!(!state.awaiting_scan("dest.md", "b"));
        assert_eq!(rescan(), Some(Ok(false)));
    }
}

#[test]
fn a_released_occupant_requests_a_fresh_scan_only_for_matching_moves() {
    let state = Coordinator::default();
    state.rescan_move("a", "a.md", "dest.md", "one", Some("owner"));
    state.rescan_move("b", "b.md", "dest.md", "two", Some("owner"));
    let watch = state.watch();
    drop(lock(&state, &keys(&["owner"], &[])));
    let scan = state.rescan_if_needed(async || {
        assert_eq!(watch.wait_for_occupant("owner", "dest.md"), ["a", "b"]);
        Ok::<_, ()>(())
    });
    assert_eq!(scan.now_or_never(), Some(Ok(true)));
    let retry = state.rescan_if_needed(async || {
        assert!(watch.wait_for_occupant("owner", "other.md").is_empty());
        Ok::<_, ()>(())
    });
    assert_eq!(retry.now_or_never(), Some(Ok(true)));
    assert!(!state.awaiting_scan("dest.md", "one"));
    assert!(!state.awaiting_scan("dest.md", "two"));
}

#[test]
fn an_old_move_receipt_cannot_forget_a_newer_move_to_the_same_path() {
    let state = Coordinator::default();
    state.watch().defer_move("old", "final.md", "a");
    state.rescan_path("final.md", "b");
    drop(lock(&state, &keys(&["old"], &["old.md"])));
    assert!(state.awaiting_scan("final.md", "b"));
    assert!(!state.awaiting_scan("final.md", "other"));
    assert_eq!(
        state
            .rescan_if_needed(async || Err::<(), _>("failed"))
            .now_or_never(),
        Some(Err("failed"))
    );
    assert!(state.awaiting_scan("final.md", "b"));
    assert_eq!(
        state
            .rescan_if_needed(async || Ok::<_, ()>(()))
            .now_or_never(),
        Some(Ok(true))
    );
    assert!(!state.awaiting_scan("final.md", "a"));
    assert!(!state.awaiting_scan("final.md", "b"));
}

#[test]
fn retry_is_bounded_and_preserves_non_state_errors() {
    for (error, expected) in [("stale", 3), ("storage", 1)] {
        let mut attempts = 0;
        let result = retry(
            async || {
                attempts += 1;
                Err::<(), _>(error)
            },
            |e| *e == "stale",
        )
        .now_or_never();
        assert_eq!(result, Some(Err(error)));
        assert_eq!(attempts, expected);
    }
}

#[test]
fn reattachment_joins_an_outstanding_lock_without_blocking_another_store() {
    let mut stores = Coordinators::default();
    let path = keys(&[], &["note.md"]);
    let first = stores.for_store("vault");
    let held = lock(&first, &path);
    drop(first);

    let other = stores.for_store("other");
    let _independent = lock(&other, &path);
    let attached = stores.for_store("vault");
    let mut waiting = Box::pin(attached.acquire(&path));
    assert!(waiting.as_mut().now_or_never().is_none());
    drop(held);
    drop(waiting.now_or_never().unwrap());
}

#[test]
fn registry_releases_idle_queues_and_prunes_unused_keys_on_attachment() {
    let mut stores = Coordinators::default();
    let first = stores.for_store("first");
    let weak = Rc::downgrade(&first.0);
    assert!(first.same_store(&stores.for_store("first")));
    drop(first);
    assert!(weak.upgrade().is_none());
    let _second = stores.for_store("second");
    assert_eq!(stores.0.len(), 1);
}

#[test]
fn pipeline_shutdown_releases_active_and_queued_path_ownership() {
    use crate::test_support::run_ready;
    use futures_util::future::join;
    use sync_resources::memory::{
        ByteBudget, PipelineUsage, Priority, Purpose, ResourceProfile, Stage, Work,
    };

    for already_locked in [false, true] {
        let memory = ByteBudget::<Vec<u8>, String>::adaptive(
            ResourceProfile::ObsidianMobile,
            None,
            sync_resources::memory::ResourceLimits {
                max_blocks: 1,
                ..Default::default()
            },
            Default::default(),
            str::to_owned,
        )
        .unwrap();
        let queue = memory.stages().unwrap();
        let owner = Coordinator::default();
        let paths = keys(&["entry"], &["file.bin"]);
        let previous = already_locked.then(|| lock(&owner, &paths));
        let work = Work {
            priority: Priority::Attachment,
            purpose: Purpose::Other,
            stage: Stage::Disk,
            bytes: 16,
        };
        let started = Cell::new(false);
        let operation = queue
            .try_start(0, work, 16, async |payload| {
                payload
                    .stage(Stage::Disk, async |grant, _| {
                        let _guard = owner.acquire(&paths).await;
                        let _body = grant.track(vec![1u8; 16])?;
                        started.set(true);
                        std::future::pending::<Result<(), String>>().await
                    })
                    .await
            })
            .unwrap()
            .unwrap();
        let queued = queue
            .try_start(0, work, 16, async |_| -> Result<(), String> {
                panic!("a queued descriptor cannot take path locks")
            })
            .unwrap()
            .unwrap();
        let ((active, pending), ()) = run_ready(join(join(operation, queued), async {
            assert_eq!(started.get(), !already_locked);
            assert_eq!(memory.usage().reserved, 32.);
            assert_eq!(memory.pending(), 1);
            assert_eq!(owner.0.locks.borrow().queues.len(), 2);
            assert!(owner.acquire(&paths).now_or_never().is_none());
            drop(lock(&owner, &keys(&["peer"], &["note.md"])));
            queue.close();
        }));
        assert!(active.is_err() && pending.is_err());
        drop(previous);
        assert!(
            owner.0.locks.borrow().queues.is_empty() && owner.0.locks.borrow().active.is_empty()
        );
        drop(lock(&owner, &paths));
        assert_eq!(queue.pipeline_usage(), PipelineUsage::default());
        assert_eq!(memory.pending(), 0);
        assert_eq!(memory.usage().reserved, 0.);
    }
}

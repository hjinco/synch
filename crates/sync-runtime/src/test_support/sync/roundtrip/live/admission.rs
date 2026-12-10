//! Exercise the public runtime queues with independent sockets. Each gate
//! suspends an actual host call, without relying on timers or executor order.
use super::*;

fn reattach(device: &Device) {
    let store = device.engine.detach_store().unwrap();
    device.engine.set_store(store, Default::default());
}

#[test]
fn paused_reads_keep_their_order_across_failure_and_auto_start() {
    async {
        let (a, _) = pair();
        let first = replica::Server::at_cursor(0);
        let second = replica::Server::at_cursor(0);
        let gate = Gate::default();
        gate.close();
        let mut read = Box::pin(a.engine.with_session(
            &a,
            Some(a.history_session(&first)),
            async |_| {
                gate.wait().await;
                Err::<(), _>("read failed".into())
            },
        ));
        assert!(read.as_mut().now_or_never().is_none());
        let mut queued = Box::pin(a.engine.with_session(
            &a,
            Some(a.history_session(&second)),
            async |socket| {
                assert_eq!(first.closed.get(), 1);
                assert!(Rc::ptr_eq(&socket, &second));
                Ok(())
            },
        ));
        assert!(queued.as_mut().now_or_never().is_none());
        let mut start = Box::pin(a.engine.start(&a));
        assert!(start.as_mut().now_or_never().is_none());
        assert!(second.opened.borrow().is_empty());
        assert_eq!(a.live.opens.get(), 0);
        gate.open();
        assert_eq!(read.await.unwrap_err(), "read failed");
        queued.await.unwrap();
        assert_eq!(second.closed.get(), 1);
        start.await.unwrap();
        let live = a.engine.links.session().unwrap();
        a.engine
            .with_session(&a, Some(a.history_session(&second)), async |socket| {
                assert!(Rc::ptr_eq(&socket, &live));
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(second.opened.borrow().len(), 1);
        assert_eq!(live.closed.get(), 0);
        a.engine.stop(&a, true).unwrap();
        assert_eq!(live.closed.get(), 1);
    }
    .now_or_never()
    .expect("socket queue stalled")
}

#[test]
fn cancellation_and_reattachment_reject_old_reads_but_admit_new_ones() {
    for cancel in [false, true] {
        async {
            let (a, _) = pair();
            let active = replica::Server::at_cursor(0);
            let waiting = replica::Server::at_cursor(0);
            let fresh = replica::Server::at_cursor(0);
            let gate = Gate::default();
            gate.close();
            let mut read = Box::pin(a.engine.with_session(
                &a,
                Some(a.history_session(&active)),
                async |_| {
                    gate.wait().await;
                    Ok(())
                },
            ));
            assert!(read.as_mut().now_or_never().is_none());
            let mut queued = Box::pin(a.engine.with_session(
                &a,
                Some(a.history_session(&waiting)),
                async |_| -> Result<()> { panic!("stale work ran") },
            ));
            assert!(queued.as_mut().now_or_never().is_none());
            let expected = if cancel {
                a.engine.stop(&a, true).unwrap();
                assert_eq!(active.closed.get(), 1);
                "Sync session was stopped."
            } else {
                reattach(&a);
                "Sync store changed during session."
            };
            let mut next = Box::pin(a.engine.with_session(
                &a,
                Some(a.history_session(&fresh)),
                async |_| Ok(()),
            ));
            assert!(next.as_mut().now_or_never().is_none());
            gate.open();
            assert_eq!(read.await.unwrap_err(), expected);
            assert_eq!(queued.await.unwrap_err(), expected);
            next.await.unwrap();
            assert_eq!(active.closed.get(), 1);
            assert!(waiting.opened.borrow().is_empty());
            assert_eq!(fresh.closed.get(), 1);
            assert!(!a.engine.core.schedule.borrow().active());
        }
        .now_or_never()
        .expect("history queue stalled")
    }
}

#[test]
fn history_rejects_a_replaced_store_during_authorization_or_open() {
    for opening in [false, true] {
        async {
            let (a, _) = pair();
            let socket = replica::Server::at_cursor(0);
            let gate = if opening {
                &socket.opening
            } else {
                &socket.authorizing
            };
            gate.close();
            let mut read = Box::pin(a.engine.with_session(
                &a,
                Some(a.history_session(&socket)),
                async |_| -> Result<()> { panic!("stale socket used") },
            ));
            assert!(read.as_mut().now_or_never().is_none());
            reattach(&a);
            gate.open();
            assert_eq!(
                read.await.unwrap_err(),
                "Sync store changed during session."
            );
            assert_eq!(socket.opened.borrow().len(), usize::from(opening));
            assert_eq!(socket.closed.get(), usize::from(opening));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn shared_history_discards_a_late_result_without_closing_the_live_socket() {
    async {
        let (a, _) = pair();
        a.start_connected().await.unwrap();
        let socket = a.engine.links.session().unwrap();
        let gate = Gate::default();
        gate.close();
        let mut read = Box::pin(a.engine.with_session(
            &a,
            Some(a.history_session(&socket)),
            async |_| {
                gate.wait().await;
                Ok("old history")
            },
        ));
        assert!(read.as_mut().now_or_never().is_none());
        reattach(&a);
        gate.open();
        assert_eq!(
            read.await.unwrap_err(),
            "Sync store changed during session."
        );
        assert_eq!(socket.closed.get(), 0);
        a.engine.stop(&a, true).unwrap();
        assert_eq!(socket.closed.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn a_stopped_handshake_closes_before_paused_history_opens() {
    async {
        let (a, _) = pair();
        a.live.initializing.close();
        let mut start = Box::pin(a.engine.start(&a));
        assert!(start.as_mut().now_or_never().is_none());
        let old = a.engine.links.session().unwrap();
        a.engine.stop(&a, false).unwrap();
        let socket = replica::Server::at_cursor(0);
        let mut read = Box::pin(a.engine.with_session(
            &a,
            Some(a.history_session(&socket)),
            async |_| {
                assert_eq!(old.closed.get(), 1);
                Ok(())
            },
        ));
        assert!(read.as_mut().now_or_never().is_none());
        assert!(socket.opened.borrow().is_empty());
        a.live.initializing.open();
        start.await.unwrap();
        read.await.unwrap();
        assert_eq!(socket.closed.get(), 1);
    }
    .now_or_never()
    .expect("stopped handshake stalled")
}

#[test]
fn shutdown_cancels_replica_and_queued_transfers_then_joins_io_and_local_writes() {
    use crate::{
        test_support::transfers::{Log, Runtime},
        transfer::Driver,
    };
    async {
        let (a, _) = pair();
        let engine = a.engine.clone();
        let socket = replica::Server::at_cursor(0);
        socket.opening.close();
        let mut replica = Box::pin(engine.pull_only(a.replica_session(&socket)).unwrap());
        assert!(replica.as_mut().now_or_never().is_none());
        let executor = Runtime::default();
        let transfers = Driver::new(executor.clone());
        let mut downloads: Vec<_> = (0..9)
            .map(|id| {
                let mut download =
                    Box::pin(transfers.download(Log::default(), async move { Ok(vec![id]) }));
                assert!(download.as_mut().now_or_never().is_none());
                download
            })
            .collect();
        let write = engine.core.local.reserve();
        let released = Cell::new(false);
        let mut shutdown = Box::pin(engine.clone().shutdown(a, transfers.clone(), async || {
            released.set(true);
            Ok(())
        }));
        assert!(engine.core.check_open().is_err());
        assert_eq!(downloads.pop().unwrap().await, Err("closed"));
        assert_eq!(
            transfers
                .download(Log::default(), async { Ok(vec![]) })
                .await,
            Err("closed")
        );
        assert!(shutdown.as_mut().now_or_never().is_none());
        executor.drain();
        for (id, download) in downloads.into_iter().enumerate() {
            assert_eq!(download.await.unwrap(), [id as u8]);
        }
        assert!(shutdown.as_mut().now_or_never().is_none());
        socket.opening.open();
        assert_eq!(replica.await.unwrap_err(), "Sync session was stopped.");
        assert_eq!(socket.closed.get(), 1);
        assert!(shutdown.as_mut().now_or_never().is_none());
        assert!(!released.get());
        drop(write);
        shutdown.await.unwrap();
        assert!(released.get());
    }
    .now_or_never()
    .expect("shutdown stalled")
}

#[test]
fn pull_only_reserved_before_reattachment_never_opens_the_replacement_store() {
    async {
        let (a, _) = pair();
        let socket = replica::Server::at_cursor(0);
        let pull = a.engine.pull_only(a.replica_session(&socket)).unwrap();
        reattach(&a);
        assert_eq!(
            pull.await.unwrap_err(),
            "Sync store changed during session."
        );
        assert!(socket.opened.borrow().is_empty());
        a.engine
            .pull_only(a.replica_session(&socket))
            .unwrap()
            .await
            .unwrap();
        assert_eq!(socket.closed.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn disposal_during_required_scan_prevents_restore() {
    use operations::LocalHost;
    async {
        let (a, _) = pair();
        a.select(selection::DeviceRules::WithoutPdf);
        a.disk().put("note.md", "new");
        a.disk().scan_read.close();
        let mut restore = Box::pin((&a).history_mutation(async |_| -> Result<()> {
            panic!("restore started after disposal")
        }));
        assert!(restore.as_mut().now_or_never().is_none());
        let shutdown = a
            .engine
            .core
            .shutdown(|| async { Ok::<_, String>(()) }, async || Ok(()));
        a.disk().scan_read.open();
        assert!(restore.await.unwrap_err().contains("disposed"));
        shutdown.await.unwrap();
        assert!(
            (&a).history_mutation(async |_| Ok(()))
                .await
                .unwrap_err()
                .contains("disposed")
        );
    }
    .now_or_never()
    .unwrap()
}

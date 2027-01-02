//! Exercise the public runtime queues with independent sockets. Each gate
//! suspends an actual host call, without relying on timers or executor order.
use super::*;
use crate::runtime::StopScope;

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
        let mut read = Box::pin(a.with_history(&first, async |_| {
            gate.wait().await;
            Err::<(), _>("read failed".into())
        }));
        assert!(read.as_mut().now_or_never().is_none());
        let mut queued = Box::pin(a.with_history(&second, async |socket| {
            assert_eq!(first.closed.get(), 1);
            assert!(Rc::ptr_eq(&socket, &second));
            Ok(())
        }));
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
        a.with_history(&second, async |socket| {
            assert!(Rc::ptr_eq(&socket, &live));
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(second.opened.borrow().len(), 1);
        assert_eq!(live.closed.get(), 0);
        a.engine.stop(&a, StopScope::All).unwrap();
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
            let mut read = Box::pin(a.with_history(&active, async |_| {
                gate.wait().await;
                Ok(())
            }));
            assert!(read.as_mut().now_or_never().is_none());
            let mut queued = Box::pin(a.with_history(&waiting, async |_| -> Result<()> {
                panic!("stale work ran")
            }));
            assert!(queued.as_mut().now_or_never().is_none());
            let expected = if cancel {
                a.engine.stop(&a, StopScope::All).unwrap();
                assert_eq!(active.closed.get(), 1);
                "Sync session was stopped."
            } else {
                reattach(&a);
                "Sync store changed during session."
            };
            let mut next = Box::pin(a.with_history(&fresh, async |_| Ok(())));
            assert!(next.as_mut().now_or_never().is_none());
            gate.open();
            assert_eq!(read.await.unwrap_err(), expected);
            assert_eq!(queued.await.unwrap_err(), expected);
            next.await.unwrap();
            assert_eq!(active.closed.get(), 1);
            assert!(waiting.opened.borrow().is_empty());
            assert_eq!(fresh.closed.get(), 1);
            assert!(!a.engine.session.scheduler.active());
        }
        .now_or_never()
        .expect("history queue stalled")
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
        let mut read = Box::pin(a.with_history(&socket, async |_| {
            gate.wait().await;
            Ok("old history")
        }));
        assert!(read.as_mut().now_or_never().is_none());
        reattach(&a);
        gate.open();
        assert_eq!(
            read.await.unwrap_err(),
            "Sync store changed during session."
        );
        assert_eq!(socket.closed.get(), 0);
        a.engine.stop(&a, StopScope::All).unwrap();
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
        a.engine.stop(&a, StopScope::AutoSync).unwrap();
        let socket = replica::Server::at_cursor(0);
        let mut read = Box::pin(a.with_history(&socket, async |_| {
            assert_eq!(old.closed.get(), 1);
            Ok(())
        }));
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
    async {
        let (a, _) = pair();
        let engine = a.engine.clone();
        let socket = replica::Server::at_cursor(0);
        socket.opening.close();
        let mut replica = Box::pin(engine.pull_only(a.replica_session(&socket)).unwrap());
        assert!(replica.as_mut().now_or_never().is_none());
        let mut executor = sync_native::Executor::default();
        let transfers =
            sync_resources::transfer::Driver::new(executor.tasks(|| "closed", |_| false));
        let mut downloads: Vec<_> = (0..9)
            .map(|id| {
                let mut download = Box::pin(transfers.download((), async move { Ok(vec![id]) }));
                assert!(download.as_mut().now_or_never().is_none());
                download
            })
            .collect();
        let write = engine.session.scheduler.local.reserve();
        let released = Cell::new(false);
        let mut shutdown = Box::pin(engine.clone().shutdown(a, transfers.clone(), async || {
            released.set(true);
            Ok(())
        }));
        assert!(engine.session.check_open().is_err());
        assert_eq!(downloads.pop().unwrap().await, Err("closed"));
        assert_eq!(
            transfers.download((), async { Ok(vec![]) }).await,
            Err("closed")
        );
        assert!(shutdown.as_mut().now_or_never().is_none());
        executor.run(transfers.close());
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
    async {
        let (a, _) = pair();
        a.select(selection::DeviceRules::WithoutPdf);
        a.disk().put("note.md", "new");
        a.disk().gates.scan_read.close();
        let mut restore = Box::pin(session::history_mutation(&a, async |_| -> Result<()> {
            panic!("restore started after disposal")
        }));
        assert!(restore.as_mut().now_or_never().is_none());
        let shutdown = a
            .engine
            .session
            .scheduler
            .shutdown(|| async { Ok::<_, String>(()) }, async || Ok(()));
        a.disk().gates.scan_read.open();
        assert!(restore.await.unwrap_err().contains("disposed"));
        shutdown.await.unwrap();
        assert!(
            session::history_mutation(&a, async |_| Ok(()))
                .await
                .unwrap_err()
                .contains("disposed")
        );
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn detach_cancels_active_and_queued_history_before_opening_the_live_socket() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        let active = replica::Server::at_cursor(0);
        let waiting = replica::Server::at_cursor(0);
        let gate = Gate::default();
        gate.close();
        let mut read = Box::pin(a.with_history(&active, async |_| {
            gate.wait().await;
            Ok(())
        }));
        assert!(read.as_mut().now_or_never().is_none());
        let mut queued = Box::pin(a.with_history(&waiting, async |_| -> Result<()> {
            panic!("cancelled history reached the transport")
        }));
        assert!(queued.as_mut().now_or_never().is_none());
        let sent = Cell::new(0);
        let mut detach = Box::pin(a.engine.detach_remote(&a, async |socket| {
            assert!(Rc::ptr_eq(&socket, &a.engine.links.session().unwrap()));
            sent.set(sent.get() + 1);
            Ok(())
        }));
        assert!(detach.as_mut().now_or_never().is_none());
        assert_eq!(active.closed.get(), 1);
        assert_eq!(a.live.opens.get(), 0);
        gate.open();
        assert_eq!(read.await.unwrap_err(), "Sync session was stopped.");
        assert_eq!(queued.await.unwrap_err(), "Sync session was stopped.");
        assert!(waiting.opened.borrow().is_empty());
        detach.await.unwrap();
        assert_eq!(sent.get(), 1);
        assert_eq!(a.live.opens.get(), 1);
        a.engine.stop(&a, StopScope::AutoSync).unwrap();
        // History submitted after cancellation belongs to a fresh lifetime.
        a.with_history(&waiting, async |_| Ok(())).await.unwrap();
        assert_eq!(waiting.closed.get(), 1);
    });
}

#[test]
fn failed_detach_uses_the_live_socket_once_and_leaves_history_available() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.start_connected().await.unwrap();
        let live = a.engine.links.session().unwrap();
        let sent = Cell::new(0);
        let result = a
            .engine
            .detach_remote(&a, async |socket| {
                assert!(Rc::ptr_eq(&socket, &live));
                sent.set(sent.get() + 1);
                Err("reply lost".into())
            })
            .await;
        assert_eq!(result.unwrap_err(), "reply lost");
        assert_eq!(sent.get(), 1);
        a.engine
            .with_history::<_, replica::Session, _>(
                &a,
                |_| panic!("live history opened an isolated session"),
                async |socket| {
                    assert!(Rc::ptr_eq(&socket, &live));
                    Ok(())
                },
            )
            .await
            .unwrap();
        assert_eq!(a.live.opens.get(), 1);
        assert_eq!(live.closed.get(), 0);
    });
}

#[test]
fn stop_during_detach_handshake_never_sends_on_the_retired_socket() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.live.initializing.close();
        let mut detach = Box::pin(
            a.engine
                .detach_remote(&a, async |_| panic!("sent after stop")),
        );
        assert!(detach.as_mut().now_or_never().is_none());
        let socket = a.engine.links.session().unwrap();
        a.engine.stop(&a, StopScope::All).unwrap();
        a.live.initializing.open();
        assert_eq!(
            detach.await.unwrap_err(),
            "Sync realtime session is not connected."
        );
        assert_eq!(socket.closed.get(), 1);
    });
}

#[test]
fn stop_or_store_replacement_during_history_handshake_closes_any_late_socket_once() {
    for stop in [false, true] {
        for opening in [false, true] {
            crate::test_support::run_ready(async {
                let (a, _) = pair();
                let socket = replica::Server::at_cursor(0);
                let gate = if opening {
                    &socket.opening
                } else {
                    &socket.authorizing
                };
                gate.close();
                let mut read = Box::pin(a.with_history(&socket, async |_| -> Result<()> {
                    panic!("cancelled history used a socket")
                }));
                assert!(read.as_mut().now_or_never().is_none());
                let expected = if stop {
                    a.engine.stop(&a, StopScope::All).unwrap();
                    "Sync session was stopped."
                } else {
                    reattach(&a);
                    "Sync store changed during session."
                };
                gate.open();
                assert_eq!(read.await.unwrap_err(), expected);
                assert_eq!(socket.opened.borrow().len(), usize::from(opening));
                assert_eq!(socket.closed.get(), usize::from(opening));
            });
        }
    }
}

#[test]
fn shared_history_and_scheduled_sync_reconnect_to_the_replacement_store() {
    use crate::driver::Driver;

    for history_first in [false, true] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            a.start_connected().await.unwrap();
            let old = a.engine.links.session().unwrap();
            b.edit("replacement.md", "pending in another vault").await;
            let id = b.entry_id("replacement.md").await;
            a.engine.detach_store();
            a.engine.set_store(b.vault.clone(), Default::default());
            assert!(a.engine.links.session().is_none());

            let history = async || {
                a.with_history(&old, async |socket| {
                    assert!(!Rc::ptr_eq(&socket, &old));
                    assert_eq!(old.closed.get(), 1);
                    Ok(socket)
                })
                .await
                .unwrap()
            };
            let first = if history_first {
                Some(history().await)
            } else {
                None
            };
            let session = Driver::connect(&a).await.unwrap().unwrap();
            assert_eq!(Driver::base(&a, &session, &id).await.unwrap(), Some(0));
            let history_socket = if let Some(first) = first {
                first
            } else {
                history().await
            };
            assert!(Rc::ptr_eq(
                &history_socket,
                &a.engine.links.session().unwrap()
            ));
            assert_eq!(a.live.opens.get(), 2);
            assert_eq!(old.closed.get(), 1);
            assert_eq!(history_socket.closed.get(), 0);
            a.engine.stop(&a, StopScope::All).unwrap();
            assert_eq!(history_socket.closed.get(), 1);
        });
    }
}

#[test]
fn a_block_batch_is_rejected_before_the_legacy_writer_scans_or_authorizes() {
    use crate::transfer::v2::LegacyTransfers;
    use sync_protocol::realtime::SyncProtocol;

    crate::test_support::run_ready(async {
        let (a, _) = pair();
        let socket = replica::Server::at_cursor(0);
        a.disk().put("note.md", "pending");
        a.engine.session.invalidate();
        a.vault.gates.authorizing.close();
        assert!(!a.engine.session.scanned());
        let result = a
            .push_legacy(
                &socket,
                a.engine.attachment().unwrap(),
                0,
                SyncProtocol::V3,
                vec![],
                0,
            )
            .await;
        assert_eq!(result.err().as_deref(), Some("Unexpected sync protocol"));
        assert!(!a.engine.session.scanned());
        assert_eq!(a.remote.uploads.get(), 0);
        assert!(a.vault.trace.requests.borrow().is_empty());
    });
}

#[test]
fn preview_binds_the_store_and_rules_before_consulting_the_socket() {
    use crate::transfer::v3::{history::preview, tests::Client};

    for reason in ["store changed", "rules changed"] {
        crate::test_support::run_ready(async {
            let (device, _) = pair();
            let device = Rc::new(device);
            let reader = Client::scheduled_reader();
            device.live.blocks.replace(Some(reader.clone()));
            let socket = replica::Server::at_cursor(0);
            socket.v3.set(true);

            let changed = device.clone();
            socket
                .on_negotiated
                .set(Some(Box::new(move || match reason {
                    "store changed" => reattach(&changed),
                    _ => changed.engine.invalidate_file_rules(),
                })));
            let result = preview(&*device, &socket, reader.retained_version(), |_, _| {
                panic!("preview used replacement authority")
            })
            .await;

            assert_eq!(result, Err::<(), _>(reason.to_owned()));
            assert_eq!(device.cursor(), 0);
        });
    }
}

#[test]
fn version_preview_cannot_outlive_its_attachment_rules_or_protocol_during_host_open() {
    use crate::transfer::v3::{history::preview, tests::Client};

    for reason in ["store changed", "rules changed", "Unexpected sync protocol"] {
        crate::test_support::run_ready(async {
            let (device, _) = pair();
            let device = Rc::new(device);
            let reader = Client::scheduled_reader();
            device.live.blocks.replace(Some(reader.clone()));
            let socket = replica::Server::at_cursor(0);
            socket.v3.set(true);

            let opening = socket.clone();
            let changed = device.during_callback("open_block", async move |device| match reason {
                "store changed" => reattach(&device),
                "rules changed" => device.engine.invalidate_file_rules(),
                _ => opening.v3.set(false),
            });
            let result = preview(&*device, &socket, reader.retained_version(), |_, _| {
                panic!("stale preview exposed content")
            })
            .await;
            changed.await;
            assert_eq!(result, Err::<(), _>(reason.to_owned()));
            assert_eq!(device.cursor(), 0);

            // A new preview on a valid session can still read the original version.
            let next = replica::Server::at_cursor(0);
            next.v3.set(true);
            let bytes = preview(&*device, &next, reader.retained_version(), |_, bytes| {
                Ok(bytes)
            })
            .await
            .unwrap();
            assert_eq!(bytes, b"from scheduler");
            assert_eq!(device.cursor(), 0);
        });
    }
}

#[test]
fn scheduled_batch_cannot_switch_between_whole_file_and_block_writers() {
    use crate::driver::Driver;

    for v3 in [false, true] {
        crate::test_support::run_ready(async {
            let (a, _) = pair();
            if v3 {
                a.live
                    .blocks
                    .replace(Some(crate::transfer::v3::tests::Client::scheduled_reader()));
            }
            a.engine.start(&a).await.unwrap();
            let session = Driver::connect(&a).await.unwrap().unwrap();
            let run = a
                .engine
                .session
                .scheduler
                .schedule
                .borrow()
                .status()
                .generation;
            let socket = a.engine.links.session().unwrap();
            assert_eq!(socket.v3.get(), v3);
            socket.v3.set(!v3);

            let mismatch = Some("Unexpected sync protocol");
            assert_eq!(Driver::pull(&a, &session).await.err().as_deref(), mismatch);
            assert_eq!(
                Driver::push(&a, &session, run, vec![])
                    .await
                    .err()
                    .as_deref(),
                mismatch
            );
            assert_eq!(
                Driver::recover(&a, &session, vec!["pending".into()])
                    .await
                    .err()
                    .as_deref(),
                mismatch
            );
            assert_eq!(a.cursor(), 0);
            assert_eq!(a.remote.uploads.get(), 0);
            assert!(a.vault.trace.requests.borrow().is_empty());
        });
    }
}

#[test]
fn an_open_session_observes_the_next_recording_interval() {
    use crate::driver::Driver;
    use sync_trace::evidence::{Detail, push::Window};
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.live
            .blocks
            .replace(Some(crate::transfer::v3::tests::Client::scheduled_reader()));
        a.engine.start(&a).await.unwrap();
        let session = Driver::connect(&a).await.unwrap().unwrap();
        assert!(a.engine.snapshot_trace().is_none());
        a.engine.set_recording(true);
        Driver::pull(&a, &session).await.unwrap();
        let snapshot = a.engine.snapshot_trace().unwrap();
        assert!(
            crate::analysis::evidence(&snapshot)
                .any(|(_, e)| matches!(e.detail, Detail::Window(Window::Admit { .. })))
        );
    });
}

#[test]
fn a_schedule_callback_cannot_redirect_work_to_a_reopened_store() {
    use crate::driver::{Driver, SESSION_STORE_CHANGED};

    for v3 in [false, true] {
        for on in ["push", "pull"] {
            crate::test_support::run_ready(async {
                let (a, _) = pair();
                if v3 {
                    a.live
                        .blocks
                        .replace(Some(crate::transfer::v3::tests::Client::scheduled_reader()));
                }
                a.engine.start(&a).await.unwrap();
                let session = Driver::connect(&a).await.unwrap().unwrap();
                let engine = a.engine.clone();
                a.live.callback.replace(Some(Callback {
                    on,
                    run: Box::new(move || {
                        let store = engine.detach_store().unwrap();
                        engine.set_store(store, Default::default());
                    }),
                }));
                let result = if on == "push" {
                    Driver::push(&a, &session, 0, vec![]).await.map(drop)
                } else {
                    Driver::pull(&a, &session).await
                };
                assert_eq!(result.unwrap_err(), SESSION_STORE_CHANGED);
                assert!(a.live.callback.borrow().is_none());
                assert_eq!(a.cursor(), 0);
                assert_eq!(a.remote.uploads.get(), 0);
                assert!(a.vault.trace.requests.borrow().is_empty());
            });
        }
    }
}

#[test]
fn scheduled_batch_cannot_transfer_or_resolve_a_stale_revision_after_reattachment() {
    use crate::driver::Driver;

    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.edit("note.md", "pending").await;
        a.engine.start(&a).await.unwrap();
        let old = Driver::connect(&a).await.unwrap().unwrap();
        let id = a.entry_id("note.md").await;
        reattach(&a);

        assert!(Driver::base(&a, &old, &id).await.is_err());
        assert!(Driver::deferred(&a, &old, &id).await.is_err());
        assert!(Driver::recover(&a, &old, vec![id.clone()]).await.is_err());
        assert!(Driver::pull(&a, &old).await.is_err());
        assert!(Driver::push(&a, &old, 0, vec![]).await.is_err());
        assert_eq!(a.cursor(), 0);
        assert_eq!(a.remote.uploads.get(), 0);
        assert!(a.vault.trace.requests.borrow().is_empty());
        let next = Driver::connect(&a).await.unwrap().unwrap();
        assert_eq!(Driver::base(&a, &next, &id).await.unwrap(), Some(0));
    });
}

#[test]
fn queued_scan_retries_interrupted_recovery_before_listing_files() {
    use session::queue_scan;
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.disk().put("note.md", "pending");
        a.disk().fail.interrupt_restore.set(true);
        let first = queue_scan(&a).unwrap();
        let mut next = Box::pin(queue_scan(&a).unwrap());
        assert!(next.as_mut().now_or_never().is_none());
        assert_eq!(first.await.err().as_deref(), Some("interrupted"));
        assert!(a.vault.mutations().await.unwrap().is_empty());
        next.await.unwrap();
        assert_eq!(a.disk().trace.restore_attempts.get(), 2);
        assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
    });
}

#[test]
fn reattachment_during_scan_or_authorization_stops_both_directions_before_network_io() {
    for push in [false, true] {
        for scanning in [false, true] {
            crate::test_support::run_ready(async {
                let (a, b) = pair();
                if push {
                    a.edit("local.md", "local").await;
                } else {
                    b.edit("remote.md", "remote").await;
                    b.push().await.unwrap();
                }
                let gate = if scanning {
                    a.disk().put("scan.md", "scan");
                    a.select(selection::DeviceRules::WithoutPdf);
                    &a.disk().gates.scan_read
                } else {
                    &a.vault.gates.authorizing
                };
                let run = async || {
                    if push {
                        a.push().await.map(drop)
                    } else {
                        a.pull(PullMode::Scheduled).await
                    }
                };
                let uploads = a.remote.uploads.get();
                gate.close();
                let mut work = Box::pin(run());
                assert!(work.as_mut().now_or_never().is_none());
                reattach(&a);
                gate.open();
                assert_eq!(work.await.unwrap_err(), "store changed");
                assert!(a.vault.trace.requests.borrow().is_empty());
                assert_eq!(a.remote.uploads.get(), uploads);
                assert_eq!(a.cursor(), 0);

                run().await.unwrap();
                if push {
                    b.pull(PullMode::Scheduled).await.unwrap();
                    assert_eq!(b.disk().text("local.md").as_deref(), Some("local"));
                } else {
                    assert_eq!(a.disk().text("remote.md").as_deref(), Some("remote"));
                }
            });
        }
    }
}

#[test]
fn shutdown_waits_for_an_admitted_scan_to_commit_before_releasing_content() {
    use session::queue_scan;
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.disk().put("note.md", "pending");
        a.disk().gates.scan_read.close();
        let mut scan = Box::pin(queue_scan(&a).unwrap());
        assert!(scan.as_mut().now_or_never().is_none());
        let released = Cell::new(false);
        let mut shutdown = Box::pin(a.engine.session.scheduler.shutdown(
            || async { Ok::<_, String>(()) },
            async || {
                released.set(true);
                Ok(())
            },
        ));
        assert!(shutdown.as_mut().now_or_never().is_none());
        assert!(!released.get());
        assert_eq!(
            queue_scan(&a).err().as_deref(),
            Some("Sync runtime is disposed.")
        );
        a.disk().gates.scan_read.open();
        assert_eq!(scan.await.unwrap().files_queued_for_upsert, 1);
        assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
        shutdown.await.unwrap();
        assert!(released.get());
    });
}

#[test]
fn closed_socket_stops_queued_transfers_before_the_host_can_request_credentials() {
    use crate::driver::connection::Socket;
    let (mut device, _) = pair();
    let socket = replica::Server::at_cursor(0);
    let policy = session::FileOperation::new(&replay::Host(device.engine.clone()), true);
    let uploads = device
        .session
        .upload_content(&socket, VAULT_ID.into(), policy.clone())
        .unwrap();
    let downloads = device.session.pull_downloads(&socket, policy).unwrap();
    let mut put = Box::pin(
        uploads.upload("blob", "note.md", vec![1], (), async |_, _, _, _| {
            panic!("stale upload requested credentials")
        }),
    );
    let mut get = Box::pin(downloads.download(
        VAULT_ID,
        "blob",
        (),
        async |_, _| -> Result<Vec<u8>> { panic!("stale download requested credentials") },
    ));
    assert!(put.as_mut().now_or_never().is_none());
    assert!(get.as_mut().now_or_never().is_none());
    socket.close().unwrap();
    assert_eq!(device.executor.run(put).unwrap_err(), "socket closed");
    assert_eq!(device.executor.run(get).unwrap_err(), "socket closed");
}

#[test]
fn auxiliary_downloads_recheck_the_original_attachment_in_queue_and_before_retry() {
    use sync_protocol::{
        realtime::{ReadSource, SyncProtocol},
        transport::DownloadRequest,
    };

    for source in [
        ReadSource::Standalone,
        ReadSource::Session(SyncProtocol::V2),
    ] {
        let (a, _) = pair();
        let a = Rc::new(a);
        let mut executor = sync_native::Executor::default();
        let transfers =
            sync_resources::transfer::Driver::new(executor.tasks(|| "closed".into(), |_| false));
        if matches!(source, ReadSource::Standalone) {
            assert!(
                a.engine
                    .auxiliary_downloads(
                        &transfers,
                        a.engine.session.scheduler.watch_store(),
                        source
                    )
                    .is_err()
            );
            a.start_connected().now_or_never().unwrap().unwrap();
        }
        let open = || {
            if matches!(source, ReadSource::Standalone) && a.engine.links.session().is_none() {
                crate::driver::Driver::connect(a.as_ref())
                    .now_or_never()
                    .unwrap()
                    .unwrap()
                    .unwrap();
            }
            a.engine
                .auxiliary_downloads(&transfers, a.engine.session.scheduler.watch_store(), source)
                .unwrap()
        };
        let downloads = open();
        let mut queued =
            Box::pin(
                downloads.download("vault", "id", (), async |_, _| -> Result<Vec<u8>> {
                    panic!("a queued GET must not reach a replacement store")
                }),
            );
        assert!(queued.as_mut().now_or_never().is_none());
        reattach(&a);
        assert_eq!(
            executor.run(queued).unwrap_err(),
            driver::SESSION_STORE_CHANGED
        );

        let downloads = open();
        let device = a.clone();
        let retried = executor.run(downloads.download(
            "vault",
            "a/b",
            (),
            async move |request, check| -> Result<Vec<u8>> {
                assert_eq!(
                    request,
                    DownloadRequest::V2Blob {
                        vault: "vault".into(),
                        id: "a/b".into()
                    }
                );
                check()?;
                reattach(&device);
                check()?;
                panic!("a refreshed token must not authorize the old GET")
            },
        ));
        assert_eq!(retried.unwrap_err(), driver::SESSION_STORE_CHANGED);
        let data = executor.run(open().download("vault", "id", (), async |_, check| {
            check()?;
            Ok(vec![1u8])
        }));
        assert_eq!(data.unwrap(), [1]);
        assert_eq!(
            a.live.opens.get(),
            if matches!(source, ReadSource::Standalone) {
                3
            } else {
                0
            }
        );
    }
}

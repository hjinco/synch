use super::*;

#[test]
fn trace_distinguishes_queued_cancellation_from_started_work() {
    let c = clock();
    c.set_trace(Some(Trace::new()));
    c.start();
    c.run(async {
        let pending = c.queue(Kind::HashAdmission);
        c.stat().await;
        drop(pending);
        let granted = c.queue(Kind::HashAdmission);
        c.stat().await;
        granted.start();
        granted.complete(0);
    });
    let trace = c.set_trace(None).unwrap();
    let mut admissions = trace
        .operations
        .iter()
        .filter(|o| o.kind == Kind::HashAdmission);
    let dropped = admissions.next().unwrap();
    assert!(!dropped.completed);
    assert_eq!(dropped.started, None);
    assert_eq!(dropped.finished, 0.5);
    let granted = admissions.next().unwrap();
    assert_eq!(granted.queued, 0.5);
    assert_eq!(granted.started, Some(1.));
    assert_eq!(
        trace.operations[granted.predecessor.unwrap()].kind,
        Kind::Stat
    );
    assert!(granted.completed);
}

fn clock() -> Clock {
    Clock::new(&Environment {
        rtt_ms: 100.,
        read_ms: 5.,
        write_ms: 10.,
        stat_ms: 0.5,
        disk_bytes_per_second: 1000,
        links: vec![
            Link {
                after_ms: 0,
                upload: 1000,
                download: 1000,
                ..Default::default()
            },
            Link {
                after_ms: 500,
                upload: 1000,
                download: 500,
                ..Default::default()
            },
        ],
        ..Default::default()
    })
}

#[test]
fn body_traffic_includes_cancelled_bytes_but_excludes_control_requests() {
    let c = clock();
    c.start();
    c.run(async {
        let mut body = std::pin::pin!(c.upload_body(1000));
        let mut timer = std::pin::pin!(c.wait(Lane::Timer, 350.));
        poll_fn(|cx| {
            assert!(body.as_mut().poll(cx).is_pending());
            timer.as_mut().poll(cx)
        })
        .await;
    });
    // 100 ms RTT + 250 ms at 1 byte/ms.
    assert_eq!(c.body_traffic().uploaded, 250);
    c.run(c.request(200, 300));
    c.run(c.download_body(400));
    assert_eq!(c.body_traffic().uploaded, 250);
    assert_eq!(c.body_traffic().downloaded, 400);
    c.start();
    assert_eq!(c.body_traffic().uploaded, 0);
    assert_eq!(c.body_traffic().downloaded, 0);
}

#[test]
fn shared_server_slots_release_before_download_and_on_cancellation() {
    use futures_util::FutureExt;
    let mut env = clock().0.borrow().environment.clone();
    env.server = Some(ServerModel {
        request_limit: 1,
        processing_ms: 5.,
        storage_ms: 15.,
    });
    let c = Clock::new(&env);
    let other = c.peer(1);
    c.run(async {
        assert!(c.process(true).now_or_never().is_none());
    });
    c.start();
    c.run(async {
        futures_util::join!(
            async {
                c.process(true).await;
                assert_eq!(c.now(), 20.);
                c.wait(Lane::Download, 100.).await;
                assert_eq!(c.now(), 120.);
            },
            async {
                other.process(false).await;
                assert_eq!(other.now(), 25.);
            },
        );
    });
    let stats = c.server_stats().unwrap();
    assert_eq!(stats.server_queue_ms, 20.);
    assert_eq!(stats.server_processing_ms, 10.);
    assert_eq!(stats.server_storage_ms, 15.);
    assert_eq!(stats.peak_server_requests, 1);
    assert_eq!(stats.server_requests, 2);
}

#[test]
fn pressure_and_failure_injection_release_buffers_even_on_cancel() {
    use futures_util::FutureExt;
    let mut env = clock().0.borrow().environment.clone();
    env.memory = Some(MemoryModel {
        capacity_bytes: 100,
        pressure_bytes: 40,
        fail_at: Some(3),
    });
    let c = Clock::new(&env);
    assert!(
        c.buffer(101).unwrap().is_none(),
        "setup is outside the model"
    );
    c.start();
    c.run(async {
        let first = c.buffer(60).unwrap();
        assert!(matches!(c.buffer(1), Err(crate::Error::Allocation)));
        drop(first);
        assert!(matches!(c.buffer(1), Err(crate::Error::Allocation)));
        let work = async {
            let _buffer = c.buffer(51).unwrap();
            c.disk(51, false).await;
        };
        assert!(work.now_or_never().is_none());
    });
    let stats = c.memory_stats().unwrap();
    assert_eq!(stats.peak_model_bytes, 100);
    assert_eq!(stats.model_allocation_failures, 2);
    assert_eq!(stats.model_allocated_bytes, 111);
    assert_eq!(stats.model_released_bytes, 111);
    c.finish_measurement();
    assert!(c.buffer(101).unwrap().is_none());
}

fn modeled_disk(depth: usize, iops: Option<u32>) -> Clock {
    let mut env = clock().0.borrow().environment.clone();
    env.read_ms = 0.;
    env.write_ms = 0.;
    env.disk_model = Some(DiskModel {
        read_bytes_per_second: Some(2000),
        write_bytes_per_second: Some(1000),
        queue_depth: Some(depth),
        iops,
    });
    env.validate().unwrap();
    Clock::new(&env)
}

#[test]
fn disk_queue_depth_and_separate_rates_account_for_contention() {
    for (depth, first) in [(1, 50.), (2, 100.)] {
        let c = modeled_disk(depth, None);
        c.set_trace(Some(Trace::new()));
        c.start();
        c.run(async {
            futures_util::join!(
                async {
                    c.disk(100, false).await;
                    assert_eq!(c.now(), first);
                },
                async {
                    c.disk(100, true).await;
                    assert_eq!(c.now(), 150.);
                }
            );
        });
        let trace = c.set_trace(None).unwrap();
        let write = trace
            .operations
            .iter()
            .find(|op| op.kind == Kind::Write)
            .unwrap();
        assert_eq!(write.started, Some(if depth == 1 { 50. } else { 0. }));
        c.start();
    }
}

#[test]
fn cancelled_disk_waiters_consume_no_slots_or_future_iops() {
    use futures_util::FutureExt;
    let c = modeled_disk(2, Some(10));
    c.run(async {
        // Cancel one active transfer and another before the next issue.
        assert!(c.disk(1000, true).now_or_never().is_none());
        assert!(c.disk(1000, true).now_or_never().is_none());
        futures_util::join!(
            async {
                c.disk(10, true).await;
                assert_eq!(c.now(), 110.);
            },
            async {
                c.stat().await;
                assert_eq!(c.now(), 200.5);
            },
            async {
                c.disk(20, false).await;
                assert_eq!(c.now(), 310.);
            },
        );
    });
    c.start();
    c.run(c.stat());
    assert_eq!(c.elapsed(), 0.5);
}

#[test]
fn handoff_and_disconnection_pause_only_the_link() {
    let mut env = clock().0.borrow().environment.clone();
    env.links[1].after_ms = 200;
    env.links[1].rtt_ms = Some(200.);
    env.links.insert(
        1,
        Link {
            after_ms: 150,
            upload: 1,
            download: 1,
            offline: true,
            ..Default::default()
        },
    );
    env.validate().unwrap();
    let c = Clock::new(&env);
    c.run(async {
        futures_util::join!(
            async {
                // 100 RTT + 50 bytes + 50 offline + 50 bytes at 500 B/s.
                c.request(0, 100).await;
                assert_eq!(c.now(), 300.);
            },
            async {
                c.wait(Lane::Timer, 160.).await;
                c.request(0, 0).await;
                assert_eq!(c.now(), 400.);
            },
            async {
                c.disk(170, true).await;
                assert_eq!(c.now(), 180.);
            },
        );
    });
    env.links.pop();
    assert!(env.validate().is_err());
}

#[test]
fn jitter_is_replayable_and_setup_does_not_shift_the_seed() {
    let timing = |seed| {
        let mut env = clock().0.borrow().environment.clone();
        env.jitter_ms = 12.;
        env.seed = seed;
        let c = Clock::new(&env);
        c.run(c.request(0, 0));
        let first = c.elapsed();
        assert!((100.0..112.0).contains(&first));
        c.start();
        c.run(c.request(0, 0));
        assert!((c.elapsed() - first).abs() < 1e-9);
        c.run(c.request(0, 0));
        c.elapsed()
    };
    let baseline = timing(73);
    assert_eq!(timing(73), baseline);
    assert_ne!(timing(74), baseline);
}

#[test]
fn timers_overlap_and_competing_transfers_share_only_their_lane() {
    let c = clock();
    c.run(async {
        futures_util::join!(
            async {
                c.request(0, 100).await;
                assert_eq!(c.now(), 300.);
            },
            async {
                c.request(0, 400).await;
                assert_eq!(c.now(), 700.);
            },
            async {
                c.request(300, 0).await;
                assert_eq!(c.now(), 400.);
            },
            async {
                c.disk(100, false).await;
                assert_eq!(c.now(), 105.);
            }
        );
    });
    c.start();
    c.run(c.request(0, 250));
    assert_eq!(c.elapsed(), 350.);
}

#[test]
fn deferred_release_runs_after_cancellation_and_can_share_bandwidth() {
    let c = clock();
    c.run(async {
        for _ in 0..2 {
            let inner = c.clone();
            c.defer(async move {
                inner.request(100, 0).await;
            });
        }
        c.disk(100, true).await;
    });
    assert_eq!(c.now(), 410.);
}

#[test]
fn cancelled_jobs_release_bandwidth_and_idle_time_earns_no_credit() {
    use futures_util::FutureExt;
    let c = clock();
    c.run(async {
        assert!(c.wait(Lane::Disk, 9000.).now_or_never().is_none());
        c.wait(Lane::Timer, 1000.).await;
        c.disk(100, true).await;
    });
    assert_eq!(c.now(), 1110.);
}

#[cfg(feature = "correctness")]
fn memory_simulation() -> crate::Simulation {
    let config = crate::Config {
        environment: clock().0.borrow().environment.clone(),
        concurrency: 2,
        readers: 2,
        batch_size: 4,
        memory_mib: 64,
        file_rules: Default::default(),
    };
    crate::Simulation::new(config, crate::RemoteKind::Memory).unwrap()
}

#[cfg(feature = "correctness")]
#[test]
fn replay_distinguishes_forced_delivery_from_cancellation_either_side_of_a_grant() {
    let simulation = memory_simulation();
    let clock = simulation.controlled_clock(|_| panic!("no choice for a single ticket"));
    let log = Recording::default();
    clock.record_execution(log.clone(), 1);
    let peer = clock.peer(1);
    let waker = Waker::noop();
    for after_grant in [false, true] {
        let mut task = Box::pin(peer.wait(Lane::Disk, 1.));
        assert!(
            task.as_mut()
                .poll(&mut Context::from_waker(waker))
                .is_pending()
        );
        if after_grant {
            assert_eq!(clock.0.borrow_mut().advance().len(), 1);
        }
        drop(task);
    }
    clock.run(peer.wait(Lane::Disk, 1.));
    let tickets: Vec<_> = log
        .take()
        .into_iter()
        .filter(|e| !matches!(e, Event::Polled { .. }))
        .collect();
    let queued = |ticket| Event::Enqueue {
        peer: 1,
        ticket,
        lane: Lane::Disk,
        not_before: 0.,
    };
    assert_eq!(
        tickets,
        [
            Event::World(1),
            queued(1),
            Event::Cancelled(1),
            queued(2),
            Event::Grant(2),
            Event::Cancelled(2),
            queued(3),
            Event::Grant(3),
            Event::Delivered(3),
        ]
    );
}

#[cfg(feature = "correctness")]
#[test]
fn unwinding_a_recorded_operation_preserves_the_prefix_and_isolates_other_runs() {
    use crate::replay::{
        capture,
        events::{Status, Work},
    };
    let first = clock();
    let log = Recording::default();
    first.record_execution(log.clone(), 1);
    let second = clock();
    let separate = Recording::default();
    second.record_execution(separate.clone(), 2);
    let result: crate::Result<()> = capture(|| {
        let _span = first.span(Kind::Commit);
        second.span(Kind::Read).complete(10);
        panic!("unexpected termination");
    });
    assert!(result.is_err());
    assert_eq!(
        log.take(),
        [
            Event::World(1),
            Event::Queued {
                peer: 0,
                work: Work::Operation(Kind::Commit)
            },
            Event::Started(1),
            Event::Finished(1, Status::Dropped),
        ]
    );
    assert_eq!(
        separate.take(),
        [
            Event::World(2),
            Event::Queued {
                peer: 0,
                work: Work::Operation(Kind::Read)
            },
            Event::Started(1),
            Event::Finished(1, Status::Complete),
        ]
    );
}

#[cfg(feature = "correctness")]
#[test]
fn direct_scans_watchers_and_request_errors_record_their_own_outcomes() {
    use crate::{
        Error, Fault,
        replay::events::{Problem, Status, Watch, Work},
    };
    use sync_runtime::{execution::listing::Request, local::events::Change};
    let simulation = memory_simulation();
    let clock = simulation.controlled_clock(|ready| ready[0]);
    let log = Recording::default();
    clock.record_execution(log.clone(), 1);
    let device = simulation.join().unwrap();
    let scan = clock.run(device.scan()).unwrap();
    assert_eq!(scan.files_scanned, 0);
    assert!(
        !clock
            .run(device.observe_change("private.md", Change::Delete))
            .unwrap()
    );
    device.faults().arm(Fault::NetworkError, 0);
    let request = Request {
        since_cursor: 0,
        target_cursor: None,
        after: None,
        limit: 1,
        entry_ids: None,
    };
    assert_eq!(
        clock.run(device.list_page(&request)).err(),
        Some(Error::Injected(Fault::NetworkError))
    );
    device.faults().take_hit();
    device.vault.put("private.md", b"secret".to_vec());
    clock.run(async {
        let mut scan = Box::pin(device.scan());
        assert!(futures_util::poll!(&mut scan).is_pending());
        let mut watch = Box::pin(device.observe_change("private.md", Change::Modify));
        assert!(futures_util::poll!(&mut watch).is_pending());
        drop(watch);
        drop(scan);
    });
    let events = log.take();
    let results: Vec<_> = events
        .iter()
        .filter_map(|event| {
            let Event::Finished(id, status) = *event else {
                return None;
            };
            let Event::Queued { peer, work } = events[id] else {
                panic!("missing request")
            };
            if matches!(
                work,
                Work::Scan | Work::Watch(_) | Work::Operation(Kind::Page)
            ) {
                assert_eq!(peer, 1);
                Some((work, status))
            } else {
                None
            }
        })
        .collect();
    assert_eq!(
        results,
        [
            (
                Work::Scan,
                Status::Scanned {
                    scanned: 0,
                    upserts: 0,
                    deletes: 0
                }
            ),
            (Work::Watch(Watch::Delete), Status::UntrackedDelete),
            (
                Work::Operation(Kind::Page),
                Status::Failed(Problem::Injected(Fault::NetworkError))
            ),
            (Work::Watch(Watch::Modify), Status::Dropped),
            (Work::Scan, Status::Dropped),
        ]
    );
    let json = serde_json::to_string(&events).unwrap();
    assert!(!json.contains("private.md") && !json.contains("secret"));
}

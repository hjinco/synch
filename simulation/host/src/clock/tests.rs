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
    let other = c.peer();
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
    assert_eq!(timing(73), timing(73));
    assert_ne!(timing(73), timing(74));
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

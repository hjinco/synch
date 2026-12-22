mod regressions;
use super::*;
use std::{cell::Cell, future::pending};

type Queue = StageQueue<Vec<u8>, String>;
type Job<'a> = Pipeline<'a, Vec<u8>, String>;

fn upload() -> Work {
    Work {
        bytes: 6,
        ..bulk(Stage::Disk, 0)
    }
}

async fn finish(job: &mut Job<'_>) -> Result<(), String> {
    job.stage(Stage::Disk, async |_, _| Ok(())).await
}

fn drained(memory: &Memory, queue: &Queue) {
    idle(memory);
    assert_eq!(queue.pipeline_usage(), PipelineUsage::default());
    let peer = memory.stages().unwrap();
    let both = run_immediate(peer.request(0, bulk(Stage::ReadAndHash, 0))).unwrap();
    let network = run_immediate(peer.request(0, bulk(Stage::Http, 0))).unwrap();
    drop((both, network));
    idle(memory);
}

#[test]
fn cancelling_a_stage_allows_the_same_pipeline_to_resume() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let job = run_immediate(queue.start(0, upload(), 3)).unwrap();
    let mut busy = Box::pin(job.stage(Stage::Disk, async |_, _| {
        pending::<Result<(), String>>().await
    }));
    assert!(busy.as_mut().now_or_never().is_none());
    let overlap = run_immediate(job.stage(Stage::Cpu, async |_, _| Ok(())));
    assert_eq!(overlap.unwrap_err(), "Overlapping pipeline stages.");
    drop(busy);
    run_immediate(job.stage(Stage::Cpu, async |_, _| Ok(()))).unwrap();
    drop(job);
    drained(&memory, &queue);
}

#[test]
fn stalls_bound_reads_and_leave_the_protected_lane_runnable() {
    for stall in [Stage::Disk, Stage::Cpu, Stage::Http] {
        let memory = mobile(2);
        let queue = memory.stages().unwrap();
        let peer = memory.stages().unwrap();
        let reads = Cell::new(0);
        let gate = Reply::default();
        let first = queue
            .try_start(0, upload(), 3, async |job| {
                let plain = job
                    .stage(Stage::Disk, async |grant, _| {
                        reads.set(reads.get() + 1);
                        if stall == Stage::Disk {
                            gate.wait().await;
                        }
                        grant.allocate(3, || Ok(vec![1u8; 3]))
                    })
                    .await?;
                let body = job
                    .stage(Stage::Cpu, async |grant, _| {
                        if stall == Stage::Cpu {
                            gate.wait().await;
                        }
                        assert_eq!(memory.usage().retained, 6.);
                        grant.allocate(3, || Ok(plain.to_vec()))
                    })
                    .await?;
                drop(plain);
                job.stage(Stage::Http, async |_, _| {
                    if stall == Stage::Http {
                        gate.wait().await;
                    }
                    assert_eq!(body.as_slice(), [1; 3]);
                    Ok(())
                })
                .await
            })
            .unwrap()
            .unwrap();
        let mut first = Box::pin(first);
        assert!(first.as_mut().now_or_never().is_none());
        let mut waiting = Vec::new();
        for _ in 0..100 {
            let request = peer
                .try_start(0, upload(), 3, async |job| {
                    job.stage(Stage::Disk, async |_, _| {
                        reads.set(reads.get() + 1);
                        Ok(())
                    })
                    .await
                })
                .unwrap();
            if let Some(request) = request {
                let mut request = Box::pin(request);
                assert!(request.as_mut().now_or_never().is_none());
                waiting.push(request);
            }
        }
        assert_eq!(reads.get(), 1);
        assert_eq!(waiting.len(), 2);
        assert_eq!(
            queue.pipeline_usage(),
            PipelineUsage {
                waiting: 2,
                bulk: 1,
                protected: 0
            }
        );
        assert_eq!((memory.pending(), memory.usage().reserved), (2, 9.));
        let note_stage = if stall == Stage::Http {
            Stage::Disk
        } else {
            Stage::Http
        };
        let note = peer
            .try_start(0, edit(note_stage, 1), 0, async |job| {
                job.stage(note_stage, async |_, _| Ok(())).await
            })
            .unwrap()
            .unwrap();
        run_immediate(note).unwrap();
        assert_eq!(reads.get(), 1);
        assert!(peer.wait_for_space(0, upload(), 3).now_or_never().is_none());
        let (space, result) = run_ready(join(peer.wait_for_space(0, upload(), 3), async {
            gate.settle(());
            first.await
        }));
        space.unwrap();
        result.unwrap();
        for next in waiting {
            run_immediate(next).unwrap();
        }
        assert_eq!(reads.get(), 3);
        drained(&memory, &peer);
    }
}

#[test]
fn a_ready_body_can_drain_through_full_lookahead_without_reacquiring_bytes() {
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let network = run_immediate(queue.request(0, edit(Stage::Http, 0))).unwrap();
    let body = queue
        .try_start(0, upload(), 3, async |job| {
            let bytes = job
                .stage(Stage::Disk, async |grant, _| grant.track(vec![0u8; 6]))
                .await?;
            job.stage(Stage::Http, async |_, _| {
                assert_eq!(bytes.len(), 6);
                assert_eq!(memory.usage().retained, 9.);
                Ok(())
            })
            .await
        })
        .unwrap()
        .unwrap();
    let mut body = Box::pin(body);
    assert!(body.as_mut().now_or_never().is_none());
    let first = queue.try_start(0, upload(), 3, finish).unwrap().unwrap();
    let second = queue.try_start(0, upload(), 3, finish).unwrap().unwrap();
    assert_eq!(memory.pending(), 3);
    assert_eq!(queue.pipeline_usage().waiting, 2);
    assert_eq!(memory.usage().reserved, 9.);
    drop(run_immediate(queue.request(0, edit(Stage::ReadAndHash, 1))).unwrap());
    drop(network);
    run_immediate(body).unwrap();
    run_immediate(first).unwrap();
    run_immediate(second).unwrap();
    drained(&memory, &queue);
}

#[test]
fn a_late_send_pins_the_payload_and_stage_across_session_shutdown() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let late = Cell::new(None);
    let body = queue
        .try_start(0, upload(), 3, async |job| {
            let bytes = job
                .stage(Stage::Disk, async |grant, _| grant.track(vec![0u8; 6]))
                .await?;
            job.stage(Stage::Http, async |_, hold| {
                late.set(Some((bytes, hold)));
                pending::<Result<(), String>>().await
            })
            .await
        })
        .unwrap()
        .unwrap();
    let mut body = Box::pin(body);
    assert!(body.as_mut().now_or_never().is_none());
    let waiting = peer.try_start(0, upload(), 3, finish).unwrap().unwrap();
    let (result, ()) = run_ready(join(body, async { queue.close() }));
    assert!(result.is_err());
    assert_eq!(memory.usage().retained, 9.);
    assert_eq!(memory.pending(), 1);
    assert_eq!(queue.pipeline_usage().bulk, 1);
    assert!(
        peer.request(0, bulk(Stage::Http, 0))
            .now_or_never()
            .is_none()
    );
    drop(late.take().unwrap());
    run_immediate(waiting).unwrap();
    drained(&memory, &peer);
}

#[test]
fn desktop_bounds_active_bodies_and_waiters_independently_across_sessions() {
    let memory = Memory::adaptive(
        ResourceProfile::Cli,
        None,
        desktop_caps(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let mut jobs = vec![];
    for n in 0..12 {
        let producer = if n % 2 == 0 { &queue } else { &peer };
        if let Some(job) = producer.try_start(0, upload(), 3, finish).unwrap() {
            jobs.push(job);
        }
    }
    assert_eq!(jobs.len(), 10);
    assert_eq!(
        queue.pipeline_usage(),
        PipelineUsage {
            waiting: 8,
            bulk: 2,
            protected: 0
        }
    );
    assert_eq!(memory.usage().reserved, 18.);
    queue.invalidate();
    assert_eq!(peer.pipeline_usage().waiting, 3);
    for (index, job) in jobs.into_iter().enumerate() {
        assert_eq!(run_immediate(job).is_ok(), index % 2 == 1);
    }
    drained(&memory, &queue);
}

#[test]
fn send_copy_must_fit_before_read_and_cannot_be_spent_on_the_body() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let work = bulk(Stage::Disk, 56);
    for bytes in [work.bytes, u64::MAX] {
        let oversized = Work { bytes, ..work };
        assert!(queue.try_start(0, oversized, 1, finish).is_err());
        assert!(run_immediate(queue.wait_for_space(0, oversized, 1)).is_err());
        drained(&memory, &queue);
    }
    let exact = queue
        .try_start(
            0,
            Work {
                bytes: work.bytes - 1,
                ..work
            },
            1,
            async |job| {
                job.stage(Stage::Disk, async |grant, _| {
                    assert!(grant.hold(work.bytes).is_err());
                    let _body = grant.hold(work.bytes - 1)?;
                    assert_eq!(memory.usage().retained, work.bytes as f64);
                    Err::<(), _>("read failed".to_owned())
                })
                .await
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(run_immediate(exact).unwrap_err(), "read failed");
    drained(&memory, &queue);
}

#[test]
fn even_empty_notes_are_bounded_and_shutdown_wakes_the_source() {
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let work = edit(Stage::Disk, 0);
    let offer = || queue.try_start(0, work, 0, finish).unwrap().unwrap();
    // One HTTP slot can serve all three prepared notes. Even zero-byte
    // files stop at the file window and the two descriptor lookahead.
    let mut running = Vec::new();
    for _ in 0..3 {
        let mut job = Box::pin(
            queue
                .try_start(0, work, 0, async |job| {
                    finish(job).await?;
                    pending::<Result<(), String>>().await
                })
                .unwrap()
                .unwrap(),
        );
        assert!(job.as_mut().now_or_never().is_none());
        running.push(job);
    }
    let (one, two) = (offer(), offer());
    assert!(queue.try_start(0, work, 0, finish).unwrap().is_none());
    assert_eq!(
        queue.pipeline_usage(),
        PipelineUsage {
            waiting: 2,
            protected: 3,
            bulk: 0
        }
    );
    let (results, ()) = run_ready(join(
        join(
            join(
                futures_util::future::join_all(running),
                queue.wait_for_space(0, work, 0),
            ),
            join(one, two),
        ),
        async { memory.cancel("shutdown".to_owned()) },
    ));
    let ((active, source), (first, second)) = results;
    for result in active.into_iter().chain([source, first, second]) {
        assert_eq!(result.unwrap_err(), "shutdown");
    }
    idle(&memory);
    assert_eq!(queue.pipeline_usage(), PipelineUsage::default());
}

#[test]
fn pricing_the_copy_as_bulk_also_excludes_the_last_http_slot() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let network = run_immediate(queue.request(0, bulk(Stage::Http, 0))).unwrap();
    let large_note = queue
        .try_start(0, edit(Stage::Disk, 8), 1, async |job| {
            finish(job).await?;
            job.stage(Stage::Http, async |_, _| Ok(())).await
        })
        .unwrap()
        .unwrap();
    let mut large_note = Box::pin(large_note);
    assert!(large_note.as_mut().now_or_never().is_none());
    assert_eq!(queue.pipeline_usage().bulk, 1);
    drop(run_immediate(queue.request(0, edit(Stage::Http, 1))).unwrap());
    drop(network);
    run_immediate(large_note).unwrap();
    drained(&memory, &queue);
}

#[test]
fn prepared_notes_let_another_reader_start_without_releasing_their_bytes() {
    let memory = Memory::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        desktop_caps(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let queue = memory.stages().unwrap();
    let work = Work {
        priority: Priority::Note,
        ..edit(Stage::Disk, 1)
    };
    let targets = memory.scheduling_targets().unwrap();
    let mut jobs = Vec::new();
    for _ in 0..targets.file_window() {
        let mut job = run_immediate(queue.start(0, work, 0)).unwrap();
        run_immediate(finish(&mut job)).unwrap();
        jobs.push(job);
    }
    let mut waiting = Box::pin(queue.start(0, work, 0));
    assert!(waiting.as_mut().now_or_never().is_none());
    assert_eq!(memory.preparation_window(), Some(targets.file_window()));
    let batch = jobs[0].batch_slot().unwrap();
    assert!(jobs[0].batch_slot().is_none());
    let mut extra = run_immediate(waiting).unwrap();
    run_immediate(finish(&mut extra)).unwrap();
    let expected = targets.file_window() + 1;
    assert_eq!(memory.preparation_window(), Some(expected));
    assert_eq!(queue.pipeline_usage().protected, expected);
    assert_eq!(memory.usage().reserved, (expected * MIB) as f64);
    drop(batch);
    assert_eq!(memory.preparation_window(), Some(targets.file_window()));
    assert!(queue.start(0, work, 0).now_or_never().is_none());
    // Continuations and a live save must still run after a batch returns.
    run_immediate(extra.stage(Stage::Cpu, async |_, _| Ok(()))).unwrap();
    let edit = run_immediate(queue.start(0, edit(Stage::Disk, 1), 0)).unwrap();
    assert!(edit.batch_slot().is_none());
    drop((extra, edit, jobs));
    drained(&memory, &queue);
}

#[test]
fn attachments_large_notes_and_single_slot_sessions_keep_the_original_window() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let initial = memory.preparation_window();
    let note = Work {
        priority: Priority::Note,
        ..edit(Stage::Disk, 1)
    };
    for work in [
        bulk(Stage::Disk, 1),
        Work {
            bytes: 2 * MIB,
            ..note
        },
        note,
    ] {
        let mut job = run_immediate(queue.start(0, work, 0)).unwrap();
        run_immediate(finish(&mut job)).unwrap();
        let permit = job.batch_slot();
        assert_eq!(
            permit.is_some(),
            work.bytes == MIB && work.priority == Priority::Note
        );
        assert_eq!(memory.preparation_window(), initial);
    }
    drained(&memory, &queue);
}

#[test]
fn batched_attachments_keep_their_bytes_and_cannot_admit_an_extra_large_file() {
    let memory = Memory::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        desktop_caps(),
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let queue = memory.stages().unwrap();
    let work = Work {
        priority: Priority::Attachment,
        bytes: MIB / 2,
        ..bulk(Stage::Disk, 0)
    };
    let start = || run_immediate(queue.start(0, work, 0)).unwrap();
    let mut first = start();
    let mut second = start();
    run_immediate(finish(&mut first)).unwrap();
    run_immediate(finish(&mut second)).unwrap();
    assert!(queue.start(0, work, 0).now_or_never().is_none());
    let parked = first.transfer_slot().unwrap();
    assert!(first.transfer_slot().is_none());
    assert!(
        queue
            .start(0, bulk(Stage::Disk, 2), 0)
            .now_or_never()
            .is_none()
    );
    let third = start();
    assert!(third.bulk());
    assert_eq!(memory.usage().reserved, (3 * work.bytes) as f64);
    drop(parked);
    drop(third);
    assert!(queue.start(0, work, 0).now_or_never().is_none());
    drop((first, second));
    drained(&memory, &queue);
}

#[test]
fn http_stage_allows_bounded_concurrent_bulk_requests_and_preserves_protected_slot() {
    use futures_util::stream::{FuturesUnordered, StreamExt};

    let desktop = Memory::adaptive(
        ResourceProfile::ObsidianDesktop,
        None,
        desktop_caps(),
        ResourceLimits::default(),
        str::to_owned,
    )
    .unwrap();
    let mobile_budget = mobile(2);
    let desktop_queue = desktop.stages().unwrap();
    let mobile_queue = mobile_budget.stages().unwrap();

    let desktop_job = run_immediate(desktop_queue.start(0, upload(), 3)).unwrap();
    let mobile_job = run_immediate(mobile_queue.start(0, upload(), 3)).unwrap();
    assert_eq!(desktop_job.http_window(), 2);
    assert_eq!(mobile_job.http_window(), 1);

    // Raising targets.blocks to 3 raises http_window to (4 - 1).min(3) = 3.
    let mut targets = desktop.scheduling_targets().unwrap();
    targets.blocks = 3;
    desktop.set_scheduling_targets(targets).unwrap();
    assert_eq!(desktop_job.http_window(), 3);

    // Consume initial Disk stage.
    run_immediate(desktop_job.stage(Stage::Disk, async |_, _| Ok(()))).unwrap();

    // Launch 3 concurrent bulk HTTP continuations without hitting the single-stage guard.
    let gate = Reply::<()>::default();
    let started = Cell::new(0usize);
    let mut in_flight = FuturesUnordered::new();
    for _ in 0..3 {
        let job = &desktop_job;
        let gate = &gate;
        let started = &started;
        in_flight.push(async move {
            job.http_stage(3, async |_, _| {
                started.set(started.get() + 1);
                gate.wait().await;
                Ok(())
            })
            .await
        });
    }
    assert!(in_flight.next().now_or_never().is_none());
    assert_eq!(started.get(), 3);

    // A 4th concurrent call on the same pipeline exceeds max_concurrent = 3.
    assert_eq!(
        run_immediate(desktop_job.http_stage(3, async |_, _| Ok(()))).unwrap_err(),
        "Concurrent HTTP stage limit exceeded."
    );

    // Sequential Cpu stage still works while HTTP continuations are in flight.
    run_immediate(desktop_job.stage(Stage::Cpu, async |_, _| Ok(()))).unwrap();

    // Protected HTTP slot (4th HTTP permit) remains available for control/notes!
    let control_permit = run_immediate(desktop_job.control(Stage::Http)).unwrap();
    drop(control_permit);

    // Dropping in_flight cancels pending HTTP continuations and releases all permits.
    drop(in_flight);
    drop(desktop_job);
    drop(mobile_job);
    drained(&desktop, &desktop_queue);
    drained(&mobile_budget, &mobile_queue);
}

#[test]
fn try_request_bulk_respects_headroom_and_waiters() {
    let memory = Memory::adaptive(
        ResourceProfile::Cli,
        None,
        ResourceLimits {
            bytes: 32,
            protected_bytes: 8,
            ..Default::default()
        },
        ResourceLimits::default(),
        str::to_owned,
    )
    .unwrap();
    memory.enable_metrics();

    // Bulk capacity is 32 - 8 = 24 bytes.
    let first = memory.try_request_bulk(16).unwrap().unwrap();
    // Only 8 bulk bytes remain, so 9 fails gracefully with None.
    assert!(memory.try_request_bulk(9).unwrap().is_none());
    let second = memory.try_request_bulk(8).unwrap().unwrap();
    assert_eq!(memory.usage().reserved, 24.);
    assert_eq!(memory.metrics().unwrap().peak_charged, 24.);

    // Dropping frees capacity immediately.
    drop(second);
    assert_eq!(memory.usage().reserved, 16.);

    // A queued byte waiter prevents try_request_bulk from jumping ahead.
    let mut waiter = Box::pin(memory.request_bulk(16));
    assert!(waiter.as_mut().now_or_never().is_none());
    assert!(memory.try_request_bulk(1).unwrap().is_none());

    drop(first);
    let granted = waiter.now_or_never().unwrap().unwrap();
    drop(granted);
    idle(&memory);
}

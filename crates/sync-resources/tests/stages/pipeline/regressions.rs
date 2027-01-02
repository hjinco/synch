use super::*;

#[test]
fn a_protected_producer_wakes_even_when_bulk_lookahead_remains_full() {
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let stalled = queue.try_start(0, upload(), 3, finish).unwrap().unwrap();
    let first = queue.try_start(0, upload(), 3, finish).unwrap().unwrap();
    let second = queue.try_start(0, upload(), 3, finish).unwrap().unwrap();
    let offer = || {
        peer.try_start(0, edit(Stage::Http, 1), 0, async |job| {
            job.stage(Stage::Http, async |_, _| Ok(())).await
        })
        .unwrap()
    };
    let busy = offer().unwrap();
    assert!(offer().is_none());
    let (ready, ()) = run_ready(join(
        peer.wait_for_space(0, edit(Stage::Http, 1), 0),
        async { drop(busy) },
    ));
    ready.unwrap();
    run_immediate(offer().unwrap()).unwrap();
    assert_eq!(peer.pipeline_usage().waiting, 2);
    drop((first, second, stalled));
    drained(&memory, &peer);
}

#[test]
fn final_detached_continuation_releases_its_payload_and_permit_together() {
    let memory = mobile(2);
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let late = Cell::new(None);
    let body = queue
        .try_start(0, bulk(Stage::Disk, 56), 0, async |job| {
            finish(job).await?;
            job.stage(Stage::Cpu, async |_, hold| {
                late.set(Some(hold));
                pending::<Result<(), String>>().await
            })
            .await
        })
        .unwrap()
        .unwrap();
    let mut body = Box::pin(body);
    assert!(body.as_mut().now_or_never().is_none());
    queue.close();
    assert!(run_immediate(body).is_err());
    let first = peer.request(
        0,
        Work {
            priority: Priority::Interactive,
            ..bulk(Stage::Cpu, 56)
        },
    );
    let last = peer.request(
        0,
        Work {
            priority: Priority::Background,
            ..bulk(Stage::Disk, 1)
        },
    );
    assert_eq!(memory.pending(), 2);
    drop(late.take().unwrap());
    drop(run_immediate(first).unwrap());
    drop(run_immediate(last).unwrap());
    drained(&memory, &peer);
}

#[test]
fn an_aged_note_cannot_be_starved_by_alternating_cpu_and_payload_pressure() {
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let cpu = run_immediate(queue.request(0, bulk(Stage::Cpu, 0))).unwrap();
    let note = queue
        .try_start(0, edit(Stage::Cpu, 1), 0, async |job| {
            job.stage(Stage::Cpu, async |_, _| Ok(())).await
        })
        .unwrap()
        .unwrap();
    for _ in 0..15 {
        drop(run_immediate(queue.request(0, bulk(Stage::Disk, 0))).unwrap());
    }

    // If the reader consumes the last protected payload slot, CPU work
    // can resume before that slot returns and repeat the cycle forever.
    let reader = queue
        .try_start(0, edit(Stage::Disk, 1), 0, finish)
        .unwrap()
        .unwrap();
    drop(cpu);
    run_immediate(note).unwrap();
    run_immediate(reader).unwrap();
    drained(&memory, &queue);
}

#[test]
fn a_peer_woken_by_stage_or_payload_release_can_invalidate_the_result() {
    use std::{
        rc::Rc,
        sync::Arc,
        task::{Context, Wake, Waker},
    };
    thread_local! {
        static OWNER: Cell<Option<Rc<Queue>>> = const { Cell::new(None) };
    }
    struct Close;
    impl Wake for Close {
        fn wake(self: Arc<Self>) {
            OWNER.take().unwrap().close();
        }
    }
    for wait_for_bytes in [false, true] {
        let memory = mobile(2);
        let queue = Rc::new(memory.stages().unwrap());
        let peer = memory.stages().unwrap();
        OWNER.set(Some(queue.clone()));
        let used = Cell::new(false);
        let job = queue
            .try_start(0, bulk(Stage::Disk, 56), 0, async |job| {
                finish(job).await?;
                used.set(true);
                Ok(())
            })
            .unwrap()
            .unwrap();
        let work = if wait_for_bytes {
            bulk(Stage::Cpu, 1)
        } else {
            bulk(Stage::Disk, 0)
        };
        let mut other = Box::pin(peer.request(0, work));
        let waker = Waker::from(Arc::new(Close));
        assert!(
            other
                .as_mut()
                .poll(&mut Context::from_waker(&waker))
                .is_pending()
        );
        assert!(run_immediate(job).is_err());
        assert_eq!(used.get(), wait_for_bytes);
        drop(run_immediate(other).unwrap());
        drained(&memory, &peer);
    }
}

#[test]
fn full_lookahead_does_not_repoll_a_producer_for_an_unrelated_release() {
    use std::{
        sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        },
        task::{Context, Wake, Waker},
    };
    struct Flag(AtomicBool);
    impl Wake for Flag {
        fn wake(self: Arc<Self>) {
            self.0.store(true, Ordering::Relaxed);
        }
    }
    let memory = mobile(1);
    let queue = memory.stages().unwrap();
    let peer = memory.stages().unwrap();
    let busy = queue.try_start(0, upload(), 3, finish).unwrap().unwrap();
    let first = queue.try_start(0, upload(), 3, finish).unwrap().unwrap();
    let second = queue.try_start(0, upload(), 3, finish).unwrap().unwrap();
    let flag = Arc::new(Flag(AtomicBool::new(false)));
    let waker = Waker::from(flag.clone());
    let mut producer = Box::pin(peer.wait_for_space(0, edit(Stage::Disk, 1), 0));
    assert!(
        producer
            .as_mut()
            .poll(&mut Context::from_waker(&waker))
            .is_pending()
    );
    drop(run_immediate(queue.request(0, bulk(Stage::Http, 0))).unwrap());
    assert!(!flag.0.load(Ordering::Relaxed));

    // Once lookahead reopens, a producer may enqueue behind the busy disk.
    drop(first);
    assert!(flag.0.load(Ordering::Relaxed));
    run_immediate(producer).unwrap();
    drop((second, busy));
    drained(&memory, &peer);
}

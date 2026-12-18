use super::runtime::{Log, Runtime};
use super::*;
use futures_util::FutureExt;
use std::cell::Cell;

#[test]
fn completion_can_close_admission_before_release_and_all_closers_join_both_lanes() {
    let runtime = Runtime::default();
    let driver = Driver::new(runtime.clone());
    let mut requests: Vec<_> = (0..9)
        .map(|id| {
            let mut request = Box::pin(driver.download(Log::default(), async move {
                assert_ne!(id, 8, "queued request must never start");
                Ok(vec![id])
            }));
            assert!(request.as_mut().now_or_never().is_none());
            request
        })
        .collect();
    let mut upload =
        std::pin::pin!(driver.upload(Log::default(), async { Ok(Outcome::Transferred((), 1)) }));
    assert!(upload.as_mut().now_or_never().is_none());
    runtime.tick();
    assert_eq!(requests.remove(0).now_or_never(), Some(Ok(vec![0])));
    let mut first = std::pin::pin!(driver.close());
    let second = driver.close();
    assert_eq!(requests.pop().unwrap().now_or_never(), Some(Err("closed")));
    assert_eq!(
        driver
            .download(Log::default(), async { Ok(vec![]) })
            .now_or_never(),
        Some(Err("closed"))
    );
    assert!(first.as_mut().now_or_never().is_none());
    runtime.drain();
    for request in requests {
        assert!(request.now_or_never().unwrap().is_ok());
    }
    assert_eq!(upload.now_or_never(), Some(Ok(())));
    assert_eq!(first.now_or_never(), Some(()));
    assert_eq!(second.now_or_never(), Some(()));
}

#[test]
fn dropping_waiters_does_not_cancel_queued_or_running_work() {
    let runtime = Runtime::default();
    let driver = Driver::new(runtime.clone());
    let count = Rc::new(Cell::new(0));
    for _ in 0..10 {
        let count = count.clone();
        assert!(
            driver
                .download(Log::default(), async move {
                    count.set(count.get() + 1);
                    Ok(vec![])
                })
                .now_or_never()
                .is_none()
        );
    }
    runtime.drain();
    assert_eq!(count.get(), 10);
    assert_eq!(driver.close().now_or_never(), Some(()));
}

#[test]
fn only_server_rejections_change_upload_outcomes() {
    use crate::transfer::{UploadFailure::*, Uploaded, v2};
    let runtime = Runtime::default();
    let driver = Driver::new(runtime.clone());
    let rejected = |status, code: &str| Rejected {
        error: "server",
        status,
        code: code.into(),
    };
    for (failure, expected, success) in [
        (rejected(409, "exists"), Ok(Uploaded::Ready), true),
        (rejected(413, "quota_exceeded"), Ok(Uploaded::Quota), false),
        (rejected(413, "size"), Ok(Uploaded::TooLarge), false),
        (rejected(503, "busy"), Err("server"), false),
        (Host("host"), Err("host"), false),
    ] {
        // A diagnostics failure cannot mask a host error or typed rejection.
        let log = Log {
            fail_end: !success,
            ..Default::default()
        };
        let mut request = std::pin::pin!(driver.upload(log.clone(), async move {
            v2::classify_upload(123, Err(failure))
        }));
        assert!(request.as_mut().now_or_never().is_none());
        runtime.drain();
        assert_eq!(request.now_or_never(), Some(expected));
        assert_eq!(*log.ends.borrow(), [success]);
    }
}

#[test]
fn upload_returns_the_protocol_reply_without_reclassifying_it() {
    let runtime = Runtime::default();
    let driver = Driver::new(runtime.clone());
    for (reply, success) in [
        (Outcome::Transferred(vec![409, 413], 32), true),
        (Outcome::Rejected(vec![409, 413], "server"), false),
    ] {
        let log = Log::default();
        let mut request = std::pin::pin!(driver.upload(log.clone(), async move { Ok(reply) }));
        assert!(request.as_mut().now_or_never().is_none());
        runtime.drain();
        assert_eq!(request.now_or_never(), Some(Ok(vec![409, 413])));
        assert_eq!(*log.ends.borrow(), [success]);
    }
}

#[test]
fn diagnostic_errors_release_slots_and_preserve_request_errors() {
    let runtime = Runtime::default();
    let driver = Driver::new(runtime.clone());
    for (fail_begin, result, expected) in [
        (true, Ok(vec![]), "begin"),
        (false, Ok(vec![]), "end"),
        (false, Err("request"), "request"),
    ] {
        let log = Log {
            fail_begin,
            fail_end: true,
            ..Default::default()
        };
        let mut request = std::pin::pin!(driver.download(log, async move {
            assert!(!fail_begin);
            result
        }));
        assert!(request.as_mut().now_or_never().is_none());
        runtime.drain();
        assert_eq!(request.now_or_never(), Some(Err(expected)));
    }
    assert_eq!(driver.close().now_or_never(), Some(()));
}

#[test]
fn uploads_fill_eight_slots_and_admit_one_waiter_per_completion() {
    let runtime = Runtime::default();
    let driver = Driver::new(runtime.clone());
    let log = Log::default();
    let mut uploads = Vec::new();
    for _ in 0..13 {
        let mut upload =
            Box::pin(driver.upload(log.clone(), async { Ok(Outcome::Transferred((), 1)) }));
        assert!(upload.as_mut().now_or_never().is_none());
        uploads.push(upload);
    }
    assert!(log.ends.borrow().is_empty());
    for (index, upload) in uploads.into_iter().enumerate() {
        assert_eq!(runtime.scheduled(), (13 - index).min(8));
        runtime.complete_one();
        assert_eq!(upload.now_or_never(), Some(Ok(())));
    }
    assert_eq!(*log.ends.borrow(), [true; 13]);
    assert_eq!(runtime.scheduled(), 0);
}

#[test]
fn only_congestion_delays_the_ninth_download_until_active_work_drops_below_four() {
    for (error, remaining) in [("503", 3), ("ETIMEDOUT", 3), ("invalid response", 7)] {
        let runtime = Runtime::default();
        let driver = Driver::new(runtime.clone());
        let mut downloads = Vec::new();
        for index in 0..9 {
            let mut download = Box::pin(driver.download(Log::default(), async move {
                if index == 0 {
                    Err(error)
                } else {
                    Ok(vec![index])
                }
            }));
            assert!(download.as_mut().now_or_never().is_none());
            downloads.push(download);
        }
        assert_eq!(runtime.scheduled(), 8);
        runtime.complete_one();
        assert_eq!(downloads.remove(0).now_or_never(), Some(Err(error)));
        for active in (remaining + 1..=7).rev() {
            assert_eq!(runtime.scheduled(), active);
            runtime.complete_one();
        }
        assert_eq!(runtime.scheduled(), remaining + 1);
        runtime.drain();
        for (i, download) in downloads.into_iter().enumerate() {
            assert_eq!(download.now_or_never(), Some(Ok(vec![i as u8 + 1])));
        }
    }
}

#[test]
fn cancelled_consumer_cannot_return_a_body_still_owned_by_the_driver() {
    use crate::memory::{ByteBudget, Reservation};
    let runtime = Runtime::default();
    let driver = Driver::new(runtime.clone());
    let budget = ByteBudget::<Vec<u8>, String>::bounded(8, str::to_owned).unwrap();
    let grant = budget.request_bulk(8).now_or_never().unwrap().unwrap();
    let body = grant.track(vec![1u8; 8]).unwrap();
    let mut send = Box::pin(driver.upload(Log::default(), async move {
        assert_eq!(body.as_slice(), [1; 8]);
        Ok(Outcome::Transferred((), body.len()))
    }));
    assert!(send.as_mut().now_or_never().is_none());
    drop(send);
    grant.release();
    let next = budget.request_bulk(8);
    let mut shutdown = Box::pin(driver.close());
    assert!(shutdown.as_mut().now_or_never().is_none());
    assert_eq!(budget.pending(), 1);
    assert_eq!(budget.usage().retained, 8.);
    runtime.drain();
    assert_eq!(shutdown.now_or_never(), Some(()));
    drop(next.now_or_never().unwrap().unwrap());
    assert_eq!(budget.usage().retained, 0.);
    assert_eq!(budget.usage().reserved, 0.);
}

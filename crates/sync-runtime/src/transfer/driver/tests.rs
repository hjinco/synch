use super::*;
use futures_util::{FutureExt, future::LocalBoxFuture};
use std::{cell::Cell, collections::VecDeque};

#[derive(Clone, Default)]
struct Runtime(Rc<RefCell<VecDeque<LocalBoxFuture<'static, ()>>>>);

impl Runtime {
    fn tick(&self) {
        let task = self.0.borrow_mut().pop_front().expect("scheduled task");
        task.now_or_never()
            .expect("fixture tasks complete in one turn");
    }
    fn drain(&self) {
        while !self.0.borrow().is_empty() {
            self.tick();
        }
    }
}

#[derive(Clone, Default)]
struct Log {
    ends: Rc<RefCell<Vec<bool>>>,
    fail_begin: bool,
    fail_end: bool,
}

impl Host for Runtime {
    type Error = &'static str;
    type Log = Log;
    fn now(&self) -> f64 {
        0.
    }
    fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        self.0.borrow_mut().push_back(task.boxed_local());
    }
    fn closed() -> Self::Error {
        "closed"
    }
    fn congested(_: &Self::Error) -> bool {
        false
    }
    async fn begin(log: &Log, _: &str) -> Result<(), Self::Error> {
        if log.fail_begin { Err("begin") } else { Ok(()) }
    }
    fn end(log: &Log, _: &str, success: bool) -> Result<(), Self::Error> {
        log.ends.borrow_mut().push(success);
        if log.fail_end { Err("end") } else { Ok(()) }
    }
}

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
    let mut upload = std::pin::pin!(driver.upload(Log::default(), 1., async { Ok(()) }));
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
    assert_eq!(upload.now_or_never(), Some(Ok(Uploaded::Ready)));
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
    use UploadFailure::*;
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
        let log = Log::default();
        let mut request =
            std::pin::pin!(driver.upload(log.clone(), 123., async move { Err(failure) }));
        assert!(request.as_mut().now_or_never().is_none());
        runtime.drain();
        assert_eq!(request.now_or_never(), Some(expected));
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

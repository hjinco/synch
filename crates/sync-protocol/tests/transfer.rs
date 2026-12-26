//! Exercise the v2 classifier through the public driver across the crate boundary.
use futures_util::{FutureExt, future::LocalBoxFuture};
use std::{cell::Cell, rc::Rc};
use sync_protocol::transport::v2::{self, UploadFailure::*, Uploaded};
use sync_resources::transfer::{self, Driver};

#[derive(Clone, Default)]
struct Runtime(Rc<Cell<Option<LocalBoxFuture<'static, ()>>>>);

impl Runtime {
    fn drain(&self) {
        while let Some(task) = self.0.take() {
            task.now_or_never().expect("test job suspended");
        }
    }
}

impl sync_platform::Executor for Runtime {
    fn now(&self) -> f64 {
        0.
    }
    fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        // One upload at a time. The driver defers slot release to another turn.
        assert!(self.0.replace(Some(task.boxed_local())).is_none());
    }
}

impl transfer::Host for Runtime {
    type Error = &'static str;
    type Log = Rc<Cell<Option<bool>>>;
    fn closed(&self) -> Self::Error {
        "closed"
    }
    fn congested(&self, _: &Self::Error) -> bool {
        false
    }
    async fn begin(_: &Self::Log, _: &str) -> Result<(), Self::Error> {
        Ok(())
    }
    fn end(log: &Self::Log, _: &str, success: bool) -> Result<(), Self::Error> {
        assert_eq!(log.replace(Some(success)), None);
        // A diagnostics failure cannot mask a host error or typed rejection.
        if success { Ok(()) } else { Err("diagnostics") }
    }
}

#[test]
fn only_server_rejections_change_upload_outcomes() {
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
        (rejected(413, "size"), Err("server"), false),
        (rejected(503, "busy"), Err("server"), false),
        (Host("host"), Err("host"), false),
    ] {
        let log = Rc::new(Cell::new(None));
        let mut request = std::pin::pin!(driver.upload(log.clone(), async move {
            v2::classify_upload(123, Err(failure))
        }));
        assert!(request.as_mut().now_or_never().is_none());
        runtime.drain();
        assert_eq!(request.now_or_never(), Some(expected));
        assert_eq!(log.get(), Some(success));
    }
}

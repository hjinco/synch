use futures_util::FutureExt;
use std::{
    cell::{Cell, RefCell},
    future::pending,
    rc::Rc,
};
use sync_runtime::{
    operations::Operations,
    scheduler::{Schedule, lifecycle::*},
};

#[test]
fn admission_distinguishes_stopped_shared_and_disposed() {
    let mut s = Schedule::default();
    assert_eq!(s.shared_session(), Ok(false));
    assert!(
        read_only(
            Rc::new(RefCell::new(Schedule::default())),
            true,
            Backup(None)
        )
        .is_err()
    );
    assert_eq!(s.start(), Ok(true));
    assert_eq!(s.start(), Ok(false));
    assert_eq!(s.shared_session(), Ok(true));
    let run = s.status().generation;
    s.stop();
    s.start().unwrap();
    assert!(s.reconnect(run, 1., 2.).is_none());
    s.dispose();
    s.stop();
    assert!(s.start().is_err());
    assert!(s.shared_session().is_err());
    assert!(read_only(Rc::new(RefCell::new(s)), false, Backup(None)).is_err());
}

struct Backup(Option<&'static str>);
impl Replica for Backup {
    type Error = &'static str;
    fn invalid(message: &'static str) -> Self::Error {
        message
    }
    async fn dirty(&self) -> Result<bool, Self::Error> {
        Ok(self.0 == Some("dirty"))
    }
    async fn blocked(&self, reason: &str) -> Result<bool, Self::Error> {
        Ok(self.0 == Some(reason))
    }
    async fn pull(&self) -> Result<(), Self::Error> {
        assert!(self.0.is_none());
        Ok(())
    }
}

#[test]
fn read_only_reserves_synchronously_and_releases_on_failure_or_cancellation() {
    let s = Rc::new(RefCell::new(Schedule::default()));
    for reason in ["dirty", "file_too_large", "incompatible_path"] {
        let work = read_only(s.clone(), false, Backup(Some(reason))).unwrap();
        s.borrow_mut().stop();
        assert!(s.borrow_mut().start().is_err());
        assert!(s.borrow().shared_session().is_err());
        assert!(work.now_or_never().unwrap().is_err());
    }
    drop(read_only(s.clone(), false, Backup(None)).unwrap());
    assert_eq!(
        read_only(s.clone(), false, Backup(None))
            .unwrap()
            .now_or_never(),
        Some(Ok(()))
    );
    let work = read_only(s.clone(), false, Backup(None)).unwrap();
    s.borrow_mut().dispose();
    assert!(work.now_or_never().unwrap().is_err());
    assert!(s.borrow().disposed());
}

#[derive(Default)]
struct Socket {
    detached: Cell<bool>,
    replace_on_unblock: bool,
    unblocked: bool,
    included: bool,
    events: RefCell<Vec<String>>,
}
impl Socket {
    fn record(&self, name: &str) -> Result<(), &'static str> {
        self.events.borrow_mut().push(name.into());
        Ok(())
    }
}
impl Session for Socket {
    type Error = &'static str;
    fn attached(&self) -> bool {
        !self.detached.get()
    }
    fn mismatch(&self) -> Self::Error {
        "cursor"
    }
    fn subscribe(&self) -> Result<(), Self::Error> {
        self.record("subscribe")
    }
    async fn unblock(&self) -> Result<bool, Self::Error> {
        self.detached.set(self.replace_on_unblock);
        Ok(self.unblocked)
    }
    async fn newly_included(&self) -> Result<bool, Self::Error> {
        self.record("rules")?;
        Ok(self.included)
    }
    fn scheduled(&self) -> Result<(), Self::Error> {
        self.record("scheduled")
    }
    fn live(&self) -> Result<(), Self::Error> {
        self.record("live")
    }
    fn ready(&self) -> Result<(), Self::Error> {
        self.record("ready")
    }
}

#[test]
fn reconnect_pulls_only_for_a_newer_cursor_or_newly_included_files() {
    for (server, included, pull) in [(10, false, false), (11, false, true), (10, true, true)] {
        let schedule = RefCell::new(Schedule::default());
        schedule.borrow_mut().start().unwrap();
        let run = schedule.borrow().status().generation;
        let socket = Socket {
            included,
            ..Socket::default()
        };
        initialize(&schedule, run, 10, server, &socket)
            .now_or_never()
            .unwrap()
            .unwrap();
        let status = schedule.borrow().status();
        assert_eq!(status.pending_pull, pull);
        assert!(!status.pending_push);
    }
}

#[test]
fn cursor_validation_precedes_subscriptions_and_work_precedes_live() {
    let s = RefCell::new(Schedule::default());
    s.borrow_mut().start().unwrap();
    let run = s.borrow().status().generation;
    let socket = Socket {
        unblocked: true,
        included: true,
        ..Socket::default()
    };
    assert_eq!(
        initialize(&s, run, 4, 3, &socket).now_or_never(),
        Some(Err("cursor"))
    );
    assert!(socket.events.borrow().is_empty());
    initialize(&s, run, 4, 4, &socket)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert!(s.borrow().status().pending_push && s.borrow().status().pending_pull);
    assert_eq!(
        *socket.events.borrow(),
        [
            "subscribe",
            "scheduled",
            "rules",
            "scheduled",
            "live",
            "ready"
        ]
    );
}

#[test]
fn replacement_keeps_durable_uploads_without_publishing_the_old_socket() {
    let s = RefCell::new(Schedule::default());
    s.borrow_mut().start().unwrap();
    let run = s.borrow().status().generation;
    let socket = Socket {
        replace_on_unblock: true,
        unblocked: true,
        ..Socket::default()
    };
    initialize(&s, run, 1, 2, &socket)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(*socket.events.borrow(), ["subscribe", "scheduled"]);
    assert!(s.borrow().status().pending_push && !s.borrow().status().pending_pull);
    assert!(!s.borrow().status().live_and_idle);
}

#[test]
fn polling_excludes_overlap_releases_on_cancel_and_ignores_a_stopped_run() {
    let s = RefCell::new(Schedule::default());
    s.borrow_mut().start().unwrap();
    let run = s.borrow().status().generation;
    let mut first = Box::pin(poll(&s, run, async || {
        pending::<Result<Changes, ()>>().await
    }));
    assert!(first.as_mut().now_or_never().is_none());
    let changed = async || {
        Ok::<_, ()>(Changes {
            files_queued_for_upsert: 1,
            files_queued_for_delete: 0,
        })
    };
    assert_eq!(poll(&s, run, changed).now_or_never(), Some(Ok(false)));
    drop(first);
    assert_eq!(poll(&s, run, changed).now_or_never(), Some(Ok(true)));
    let late = poll(&s, run, async || {
        s.borrow_mut().stop();
        s.borrow_mut().start().unwrap();
        changed().await
    });
    assert_eq!(late.now_or_never(), Some(Ok(false)));
}

#[test]
fn shutdown_closes_admission_then_waits_for_socket_and_local_writes() {
    let ops = Operations::default();
    let socket = ops.sockets.reserve();
    let released = Cell::new(false);
    let mut shutdown = Box::pin(ops.shutdown(
        || {
            assert!(ops.schedule.borrow_mut().start().is_err());
            async { Ok::<_, ()>(()) }
        },
        async || {
            released.set(true);
            Ok(())
        },
    ));
    assert!(shutdown.as_mut().now_or_never().is_none());
    let write = ops.local.reserve();
    drop(socket);
    assert!(shutdown.as_mut().now_or_never().is_none());
    assert!(!released.get());
    drop(write);
    assert_eq!(shutdown.now_or_never(), Some(Ok(())));
    assert!(released.get());
}

#[test]
fn queued_socket_waits_for_failure_and_skips_a_canceled_request() {
    let ops = Operations::default();
    let first = ops.sockets.submit(|| async { Err::<(), _>("failed") });
    let canceled = ops
        .sockets
        .submit(|| async { panic!("canceled request ran") });
    let mut last = Box::pin(ops.sockets.submit(|| async { 42 }));
    assert!(last.as_mut().now_or_never().is_none());
    drop(canceled);
    assert_eq!(first.now_or_never(), Some(Err("failed")));
    assert_eq!(last.now_or_never(), Some(42));
}

#[test]
fn session_tasks_overlap_but_shutdown_waits_for_their_last_local_write() {
    let ops = Operations::default();
    let first = ops.track_session(pending::<()>());
    assert_eq!(ops.track_session(async { 42 }).now_or_never(), Some(42));
    let mut shutdown = Box::pin(ops.shutdown(|| async { Ok::<_, ()>(()) }, async || Ok(())));
    assert!(shutdown.as_mut().now_or_never().is_none());
    let write = ops.local.reserve();
    drop(first);
    assert!(shutdown.as_mut().now_or_never().is_none());
    drop(write);
    assert_eq!(shutdown.now_or_never(), Some(Ok(())));
}

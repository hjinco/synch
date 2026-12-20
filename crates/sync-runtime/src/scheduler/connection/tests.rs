use super::*;
use crate::scheduler::errors::{FailureHost, Kind, Stopped};
use crate::test_support::Gate;
use futures_util::FutureExt;
use std::future::pending;

type Result<T = ()> = std::result::Result<T, &'static str>;

#[derive(Default)]
struct Device {
    ops: Scheduler,
    links: Connections<Rc<Device>>,
    replace_on: Cell<Option<&'static str>>,
    log: RefCell<Vec<String>>,
    stopped: Cell<bool>,
    fail_send: Cell<Option<&'static str>>,
    watch_on_storage: RefCell<Option<Vec<String>>>,
    storage_attached: RefCell<Vec<bool>>,
    token_gate: Gate,
    credential_error: Cell<Option<&'static str>>,
    cursor_gate: Gate,
    open_gate: Gate,
    init_gate: Gate,
    unblocked: Cell<bool>,
    unsupported: Cell<bool>,

    missing_hello: Cell<bool>,
    fail_open: Cell<bool>,
    sessions: IsolatedSessions<Rc<Device>>,
    events: RefCell<Option<Rc<Events<Rc<Device>>>>>,
}

impl Device {
    fn record(&self, event: impl Into<String>) {
        self.log.borrow_mut().push(event.into());
    }
    fn send(&self, event: impl Into<String>) -> Result {
        self.record(event);
        if let Some(error) = self.fail_send.take() {
            Err(error)
        } else {
            Ok(())
        }
    }
    fn take(&self) -> Vec<String> {
        self.log.take()
    }
}
impl Socket for Rc<Device> {
    type Error = &'static str;
    type Selection = ();
    fn cursor(&self) -> Result<u64> {
        Ok(0)
    }
    fn close(&self) -> Result {
        self.record("close");
        Ok(())
    }
    fn protocol_error() -> Self::Error {
        "Unexpected sync protocol"
    }
    fn negotiated(&self) -> Result<crate::realtime::NegotiatedSession> {
        use crate::realtime::{Capabilities, Deployment, NegotiatedSession, SyncProtocol};
        if self.missing_hello.get() {
            return Err("closed");
        }
        Ok(NegotiatedSession {
            capabilities: Capabilities {
                deployment: Deployment::SelfHosted,
                api_version: None,
                presence: !self.unsupported.get(),
            },
            protocol: SyncProtocol::V2,
        })
    }
    fn storage(&self, watch: bool) -> Result {
        self.send(if watch { "storage" } else { "unwatch storage" })
    }
    fn watch(&self, ids: Option<&[String]>) -> Result {
        self.send(
            ids.map(|v| format!("watch {}", v.join(",")))
                .unwrap_or_else(|| "unwatch".into()),
        )
    }
    fn publish(&self, update: Option<(&str, &())>) -> Result {
        self.send(if update.is_some() { "publish" } else { "clear" })
    }
}

impl FailureHost<&'static str> for Rc<Device> {
    fn classify(&self, error: &&'static str) -> Result<Option<Kind>> {
        self.replace_if_requested("classify")?;
        Ok(match *error {
            "paused" => Some(Kind::Paused),
            "closed" => Some(Kind::Connection),
            "history" => Some(Kind::History),
            "unavailable" => Some(Kind::Unavailable),
            _ => None,
        })
    }
    fn stop_active(&self) -> Result<bool> {
        if self.stopped.replace(true) {
            return Ok(false);
        }
        self.record("stop");
        Ok(true)
    }
    fn surface(&self, error: &&'static str) -> Result {
        self.record(*error);
        Ok(())
    }
    fn stopped(&self, reason: Stopped<'_, &'static str>) -> Result {
        let Stopped::Error(stop, _) = reason else {
            unreachable!()
        };
        self.record(stop.name());
        Ok(())
    }
    fn unavailable(&self, _: &&'static str) -> Result {
        self.record("notice");
        Ok(())
    }
}
#[test]
fn terminal_events_notify_once_in_order_without_reconnecting() {
    for (error, expected) in [
        ("paused", ["stop", "paused", "sync_paused"]),
        ("history", ["stop", "history", "sync_history_mismatch"]),
        (
            "unavailable",
            ["stop", "remote_vault_unavailable", "notice"],
        ),
    ] {
        let io = listening_device();
        let listener = io.listener();
        if error == "paused" {
            listener.error(&error).unwrap();
        }
        for _ in 0..2 {
            listener.closed(1006, "", Some(&error)).unwrap();
        }
        assert_eq!(io.take(), expected);
        assert_eq!(io.ops.timers.delay(Timer::Reconnect), None);
    }
}

impl Clock for Rc<Device> {
    fn schedule(&self, _: crate::scheduler::Tick) -> crate::scheduler::CancelTimer {
        Box::new(|| {})
    }
}
impl Host for Rc<Device> {
    type Error = &'static str;
    type Socket = Self;
    type Credentials = ();
    fn invalid(message: &'static str) -> Self::Error {
        message
    }
    async fn credentials(&self) -> Result {
        self.record("token");
        self.token_gate.wait().await;
        self.credential_error.take().map_or(Ok(()), Err)
    }
    async fn cursor(&self, _: &()) -> Result<u64> {
        self.cursor_gate.wait().await;
        Ok(0)
    }
    async fn open(&self, _: (), _: u64) -> Result<Self> {
        self.record("open");
        self.open_gate.wait().await;
        if self.fail_open.get() {
            return Err("offline");
        }
        Ok(self.clone())
    }
    fn abort(&self) {
        self.record("abort")
    }
    fn mismatch(&self, _: &str) -> Self::Error {
        "mismatch"
    }
    fn state(&self, name: &str) -> Result {
        self.record(name);
        Ok(())
    }
    fn reconnect_delays(&self) -> (Option<f64>, Option<f64>) {
        (Some(10.), Some(100.))
    }
    fn storage(&self, socket: Option<&Self>) -> Result {
        self.storage_attached.borrow_mut().push(socket.is_some());
        if let Some(ids) = self.watch_on_storage.take() {
            self.links.change(self, Change::Presence(Some(ids)))?;
        }
        Ok(())
    }
    fn availability(&self, enabled: bool) -> Result {
        self.record(if enabled { "available" } else { "unavailable" });
        Ok(())
    }
    fn reset_presence(&self) -> Result {
        self.record("reset");
        Ok(())
    }
    async fn unblock(&self, _: &Self, changes: &crate::push::blocked::Changes) -> Result {
        self.init_gate.wait().await;
        if self.unblocked.get() {
            changes.record();
        }
        Ok(())
    }
    fn notify_blocked(&self) -> Result {
        self.record("blocked");
        Ok(())
    }
    async fn newly_included(&self) -> Result<bool> {
        Ok(false)
    }
    fn scheduled(&self) -> Result {
        Ok(())
    }
    fn ready(&self) -> Result {
        self.record("ready");
        Ok(())
    }
}

impl Isolated for Rc<Device> {
    type Error = &'static str;
    type Socket = Self;
    type Token = ();
    fn sessions(&self) -> &IsolatedSessions<Self> {
        &self.sessions
    }
    fn invalid(message: &'static str) -> Self::Error {
        message
    }
    fn mismatch(&self, _: &str) -> Self::Error {
        "mismatch"
    }
    async fn token(&self) -> Result {
        self.credentials().await
    }
    async fn open(&self, _: (), cursor: u64, events: Rc<Events<Self>>) -> Result<Self> {
        self.events.replace(Some(events));
        Host::open(self, (), cursor).await
    }
}

fn setup() -> (Scheduler, Connections<Rc<Device>>, Rc<Device>) {
    let ops = Scheduler::default();
    ops.schedule.borrow_mut().start().unwrap();
    (ops, Connections::default(), Rc::default())
}

#[test]
fn concurrent_callers_join_one_open_and_restart_discards_the_late_socket() {
    let (ops, links, io) = setup();
    io.open_gate.close();
    let mut first = Box::pin(links.ensure(&ops, &io));
    assert!(first.as_mut().now_or_never().is_none());
    ops.schedule.borrow_mut().stop();
    links.stop(&io).unwrap();
    ops.schedule.borrow_mut().start().unwrap();
    let mut next = Box::pin(links.ensure(&ops, &io));
    assert!(next.as_mut().now_or_never().is_none());
    io.open_gate.open();
    first.now_or_never().unwrap().unwrap();
    next.now_or_never().unwrap().unwrap();
    assert_eq!(
        io.take(),
        [
            "connecting",
            "token",
            "open",
            "abort",
            "reset",
            "close",
            "connecting",
            "token",
            "open",
            "live",
            "ready"
        ]
    );
    assert!(!links.connecting());
    assert!(!ops.sockets.busy());
}

#[test]
fn only_successful_watches_replace_the_last_sent_list() {
    let (ops, links, io) = setup();
    let change = |c| links.change(&io, c).unwrap();
    change(Change::Presence(Some(vec![
        " a ".into(),
        "b".into(),
        "a".into(),
    ])));
    links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
    assert_eq!(
        io.take(),
        ["connecting", "token", "open", "watch a,b", "live", "ready"]
    );
    change(Change::Presence(Some(vec!["b".into(), "a".into()])));
    io.fail_send.set(Some("send failed"));
    change(Change::Presence(Some(vec!["new".into()])));
    change(Change::Presence(None));
    change(Change::Presence(None));
    change(Change::Presence(Some(vec![])));
    assert_eq!(
        io.take(),
        ["watch new", "send failed", "reset", "unwatch", "watch "]
    );
    io.fail_send.set(Some("send failed"));
    for _ in 0..3 {
        change(Change::Presence(Some(vec!["retry".into()])));
    }
    assert_eq!(io.take(), ["watch retry", "send failed", "watch retry"]);
}

#[test]
fn failed_unsubscribe_allows_retry_or_restoring_the_same_watch() {
    for restore in [false, true] {
        let (ops, links, io) = setup();
        let change = |c| links.change(&io, c).unwrap();
        let watch = || Change::Presence(Some(vec!["note".into()]));
        change(watch());
        links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
        change(Change::Availability(true));
        io.take();
        io.fail_send.set(Some("send failed"));
        change(Change::Presence(None));
        assert_eq!(
            io.take(),
            ["unavailable", "reset", "unwatch", "send failed"]
        );
        for _ in 0..2 {
            change(if restore {
                watch()
            } else {
                Change::Presence(None)
            });
        }
        assert_eq!(io.take(), [if restore { "watch note" } else { "unwatch" }]);
    }
}

#[test]
fn clear_is_deduplicated_only_after_success_and_until_publication_or_availability_changes() {
    let (ops, links, io) = setup();
    let change = |c| links.change(&io, c).unwrap();
    change(Change::Presence(Some(vec![])));
    links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
    io.take();
    change(Change::Clear);
    change(Change::Availability(true));
    io.fail_send.set(Some("send failed"));
    for _ in 0..3 {
        change(Change::Clear);
    }
    change(Change::Publish("a".into(), ()));
    change(Change::Clear);
    change(Change::Availability(false));
    change(Change::Clear);
    change(Change::Availability(true));
    change(Change::Clear);
    assert_eq!(
        io.take(),
        [
            "available",
            "clear",
            "send failed",
            "clear",
            "publish",
            "clear",
            "unavailable",
            "available",
            "clear"
        ]
    );
}

#[test]
fn isolated_abort_closes_a_late_socket_without_running_work() {
    let io = Rc::new(Device::default());
    io.open_gate.close();
    let store = io.ops.watch_store();
    let mut work = Box::pin(isolated(
        &io,
        &store,
        async || Ok(0),
        false,
        async |_| -> Result { panic!("canceled work ran") },
    ));
    assert!(work.as_mut().now_or_never().is_none());
    io.sessions.cancel();
    io.open_gate.open();
    assert_eq!(work.now_or_never(), Some(Err("Sync session was stopped.")));
    assert_eq!(io.take(), ["token", "open", "close"]);
}

#[test]
fn cancellation_closes_once_and_rejects_queued_work_before_authentication() {
    let io = Rc::new(Device::default());
    let store = io.ops.watch_store();
    let mut work = Box::pin(isolated(
        &io,
        &store,
        async || Ok(0),
        false,
        async |_| pending::<Result>().await,
    ));
    assert!(work.as_mut().now_or_never().is_none());
    io.sessions.cancel();
    assert_eq!(io.take(), ["token", "open", "close"]);
    io.sessions.cancel();
    drop(work);
    assert_eq!(
        isolated(&io, &store, async || Ok(0), false, async |_| Ok(())).now_or_never(),
        Some(Err("Sync session was stopped."))
    );
    assert!(io.take().is_empty());
}

#[test]
fn dropping_isolated_work_closes_exactly_once() {
    let io = Rc::new(Device::default());
    let store = io.ops.watch_store();
    let mut work = Box::pin(isolated(
        &io,
        &store,
        async || Ok(0),
        false,
        async |_| pending::<Result>().await,
    ));
    assert!(work.as_mut().now_or_never().is_none());
    drop(work);
    assert_eq!(io.take(), ["token", "open", "close"]);
}

#[test]
fn isolated_error_during_open_skips_work_and_closes_the_socket() {
    let io = Rc::new(Device::default());
    io.open_gate.close();
    let store = io.ops.watch_store();
    let mut work = Box::pin(isolated(
        &io,
        &store,
        async || Ok(0),
        false,
        async |_| -> Result { panic!("started work after the opening callback failed") },
    ));
    assert!(work.as_mut().now_or_never().is_none());
    io.events.borrow().as_ref().unwrap().fail("opening");
    io.open_gate.open();
    assert_eq!(work.now_or_never(), Some(Err("opening")));
    assert_eq!(io.take(), ["token", "open", "close"]);
}

#[test]
fn isolated_preserves_first_error_even_if_work_succeeds() {
    let io = Rc::new(Device::default());
    let result = isolated(
        &io,
        &io.ops.watch_store(),
        async || Ok(0),
        false,
        async |_| {
            let events = io.events.borrow();
            let events = events.as_ref().unwrap();
            events.fail("first");
            events.fail("second");
            Ok(())
        },
    )
    .now_or_never();
    assert_eq!(result, Some(Err("first")));
    assert_eq!(io.take(), ["token", "open", "close"]);
}

#[test]
fn runtime_keeps_store_and_locks_together_across_detach_and_reattach() {
    use crate::{SyncRuntime, coordinator::Coordinator};

    let runtime = SyncRuntime::<Rc<Device>, &str>::default();
    let first = Coordinator::default();
    runtime.set_store("first", first.clone());
    let epoch = runtime.core.scheduler.store_epoch();
    runtime.set_store("first", first.clone());
    assert_eq!(runtime.core.scheduler.store_epoch(), epoch);
    assert!(runtime.coordinator().unwrap().same_store(&first));

    let second = Coordinator::default();
    runtime.set_store("second", second.clone());
    assert_ne!(runtime.core.scheduler.store_epoch(), epoch);
    assert_eq!(runtime.store(), Some("second"));
    assert!(runtime.coordinator().unwrap().same_store(&second));

    let epoch = runtime.core.scheduler.store_epoch();
    assert_eq!(runtime.detach_store(), Some("second"));
    assert!(runtime.coordinator().is_none());
    assert_eq!(runtime.detach_store(), None);
    runtime.set_store("second", second);
    assert_ne!(runtime.core.scheduler.store_epoch(), epoch);
}

#[test]
fn stop_during_authentication_discards_credentials_even_if_restarted() {
    for restart in [false, true] {
        let (ops, links, io) = setup();
        io.token_gate.close();
        let mut old = std::pin::pin!(links.ensure(&ops, &io));
        assert!(old.as_mut().now_or_never().is_none());
        assert_eq!(io.take(), ["connecting", "token"]);
        ops.schedule.borrow_mut().stop();
        links.stop(&io).unwrap();
        if restart {
            ops.schedule.borrow_mut().start().unwrap();
        }
        io.token_gate.open();
        old.now_or_never().unwrap().unwrap();
        assert_eq!(io.take(), ["abort", "reset"]);
        assert!(links.session().is_none());
        if restart {
            links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
            assert_eq!(io.take(), ["connecting", "token", "open", "live", "ready"]);
        }
    }
}

#[test]
fn late_initialization_cannot_publish_a_stopped_session_or_queue_uploads() {
    let (ops, links, io) = setup();
    io.init_gate.close();
    io.unblocked.set(true);
    let mut opening = std::pin::pin!(links.ensure(&ops, &io));
    assert!(opening.as_mut().now_or_never().is_none());
    assert_eq!(io.take(), ["connecting", "token", "open"]);
    ops.schedule.borrow_mut().stop();
    links.stop(&io).unwrap();
    io.init_gate.open();
    opening.now_or_never().unwrap().unwrap();
    assert_eq!(io.take(), ["abort", "reset", "close"]);
    let state = ops.schedule.borrow().status();
    assert!(!state.active && !state.pending_push);
    assert!(links.session().is_none());
}

#[test]
fn switching_stores_during_unblock_neither_notifies_nor_schedules_the_replacement() {
    let (ops, links, io) = setup();
    links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
    io.take();
    io.init_gate.close();
    io.unblocked.set(true);
    let mut policy = std::pin::pin!(links.policy(&ops, &io));
    assert!(policy.as_mut().now_or_never().is_none());
    ops.change_store();
    io.init_gate.open();
    assert!(!policy.now_or_never().unwrap().unwrap());
    assert!(!ops.schedule.borrow().status().pending_push);
    assert!(!io.take().iter().any(|event| event == "blocked"));
}

#[test]
fn late_policy_update_cannot_schedule_uploads_for_a_replacement() {
    let (ops, links, io) = setup();
    links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
    io.init_gate.close();
    let mut policy = std::pin::pin!(links.policy(&ops, &io));
    assert!(policy.as_mut().now_or_never().is_none());
    ops.schedule.borrow_mut().stop();
    links.stop(&io).unwrap();
    ops.schedule.borrow_mut().start().unwrap();
    io.init_gate.open();
    links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
    io.unblocked.set(true);
    assert!(!policy.now_or_never().unwrap().unwrap());
    let state = ops.schedule.borrow().status();
    assert!(state.active && !state.pending_push);
}

#[test]
fn resume_reuses_a_live_session_and_bypasses_reconnect_backoff_only_while_active() {
    let (ops, links, io) = setup();
    let resume = || links.resume(&ops, &io).now_or_never().unwrap().unwrap();
    resume();
    resume();
    assert_eq!(io.take(), ["connecting", "token", "open", "live", "ready"]);
    links.disconnected(&ops, &io).unwrap();
    assert_eq!(ops.timers.delay(Timer::Reconnect), Some(10.));
    io.take();
    resume();
    assert_eq!(ops.timers.delay(Timer::Reconnect), None);
    assert_eq!(io.take(), ["connecting", "token", "open", "live", "ready"]);
    ops.schedule.borrow_mut().stop();
    links.stop(&io).unwrap();
    io.take();
    resume();
    assert!(io.take().is_empty());
}

#[test]
fn reconnect_restores_watches_using_the_new_sockets_capabilities() {
    let (ops, links, io) = setup();
    let change = |c| links.change(&io, c).unwrap();
    change(Change::Storage(true));
    change(Change::Presence(Some(vec!["note".into()])));
    io.unsupported.set(true);
    links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
    assert_eq!(
        io.take(),
        ["connecting", "token", "open", "storage", "live", "ready"]
    );
    links.disconnected(&ops, &io).unwrap();
    io.take();
    io.unsupported.set(false);
    links.resume(&ops, &io).now_or_never().unwrap().unwrap();
    assert_eq!(
        io.take(),
        [
            "connecting",
            "token",
            "open",
            "storage",
            "watch note",
            "live",
            "ready"
        ]
    );
    change(Change::Clear);
    assert!(io.take().is_empty());
    change(Change::Availability(true));
    change(Change::Clear);
    change(Change::Clear);
    assert_eq!(io.take(), ["available", "clear"]);
    links.disconnected(&ops, &io).unwrap();
    assert_eq!(
        io.take(),
        ["abort", "unavailable", "reset", "close", "reconnecting"]
    );
}

#[test]
fn failed_handshakes_back_off_until_a_live_session_resets_the_delay() {
    let (ops, links, io) = setup();
    io.fail_open.set(true);
    for delay in [10., 20., 40., 80., 100., 100.] {
        ops.timers.set(&io, Timer::Reconnect, None);
        links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
        assert!(links.session().is_none());
        assert_eq!(ops.timers.delay(Timer::Reconnect), Some(delay));
        let events = io.take();
        assert!(events.iter().any(|e| e == "offline"));
        assert!(!events.iter().any(|e| e == "ready"));
    }
    io.fail_open.set(false);
    links.resume(&ops, &io).now_or_never().unwrap().unwrap();
    assert!(links.session().is_some());
    assert_eq!(ops.timers.delay(Timer::Reconnect), None);
    links.disconnected(&ops, &io).unwrap();
    assert_eq!(ops.timers.delay(Timer::Reconnect), Some(10.));
}

impl Device {
    fn replace_if_requested(self: &Rc<Self>, event: &str) -> Result {
        if self.replace_on.get() == Some(event) {
            self.links.stop(self)?;
        }
        Ok(())
    }
    fn listener(self: &Rc<Self>) -> Listener<Rc<Self>> {
        Listener::Auto {
            run: self.clone(),
            epoch: self.links.epoch(),
            store: self.ops.watch_store(),
            vault: (),
        }
    }
}

fn listening_device() -> Rc<Device> {
    let io = Rc::new(Device::default());
    io.ops.schedule.borrow_mut().start().unwrap();
    io
}

#[test]
fn surfaced_socket_faults_are_scoped_to_one_drain() {
    let io = listening_device();
    let listener = io.listener();
    let observed = io.links.observe_errors();
    listener.error(&"replaced").unwrap();
    assert!(observed(&"replaced"));
    assert!(!observed(&"disk error"));
    listener.error(&"closed").unwrap();
    assert!(!observed(&"closed"));
    let handshake = io.links.observe_errors();
    assert!(!handshake(&"replaced"));
    listener.error(&"second fault").unwrap();
    assert!(handshake(&"second fault"));
    assert!(observed(&"replaced"));
    assert!(observed(&"second fault"));
    drop(handshake);
    drop(observed);
    let next = io.links.observe_errors();
    assert!(!next(&"replaced"));
    listener.error(&"replaced").unwrap();
    assert!(next(&"replaced"));
    assert_eq!(io.take(), ["replaced", "second fault", "replaced"]);
}

#[test]
fn error_classification_cannot_stop_a_replacement_connection() {
    let io = listening_device();
    io.replace_on.set(Some("classify"));
    io.listener().error(&"paused").unwrap();
    assert_eq!(io.take(), ["abort", "reset"]);
}

#[test]
fn vault_unavailability_takes_precedence_over_a_generic_close_fault() {
    let io = listening_device();
    io.listener().closed(4001, "", Some(&"paused")).unwrap();
    assert_eq!(io.take(), ["stop", "remote_vault_unavailable", "notice"]);
    assert_eq!(io.ops.timers.delay(Timer::Reconnect), None);
}

impl ListenerHost for Rc<Device> {
    type Vault = ();
    fn listener_state(&self) -> ListenerState<'_, Self> {
        ListenerState {
            connections: &self.links,
            scheduler: &self.ops,
        }
    }
    fn unavailable_close(&self, code: u16, _: &str, _: &()) -> Result<Option<&'static str>> {
        self.replace_if_requested("close")?;
        Ok((code == 4001).then_some("unavailable"))
    }
    fn request_pull(&self) {
        self.record("pull");
    }
    fn update_storage(&self, _: &crate::realtime::Storage) -> Result {
        self.record("storage");
        self.replace_if_requested("storage")
    }
    fn apply_policy(&self) {
        self.record("policy");
    }
    fn presence(&self, _: &serde_json::Value) -> Result {
        self.send("presence")
    }
    fn cleared(&self, _: &str) -> Result {
        self.send("cleared")
    }
}

#[test]
fn replaced_listener_cannot_stop_or_reconnect_the_current_run() {
    use crate::realtime::Notification;
    let io = listening_device();
    io.links
        .ensure(&io.ops, &io)
        .now_or_never()
        .unwrap()
        .unwrap();
    let old = io.listener();
    old.closed(1006, "", None).unwrap();
    io.links
        .resume(&io.ops, &io)
        .now_or_never()
        .unwrap()
        .unwrap();
    io.take();
    old.error(&"paused").unwrap();
    old.closed(1006, "", None).unwrap();
    for event in [
        Notification::Cursor(1),
        Notification::Storage(Default::default()),
        Notification::Policy(Default::default(), Default::default()),
        Notification::Presence(serde_json::json!({})),
        Notification::Cleared("old".into()),
        Notification::Availability(true),
    ] {
        old.notify(event).unwrap();
    }
    io.listener().notify(Notification::Cursor(2)).unwrap();
    assert_eq!(io.take(), ["pull"]);
    assert!(io.links.session().is_some());
    assert_eq!(io.ops.timers.delay(Timer::Reconnect), None);
    io.listener().closed(1006, "", None).unwrap();
    assert_eq!(io.ops.timers.delay(Timer::Reconnect), Some(10.));
}

#[test]
fn close_rechecks_ownership_after_each_host_callback() {
    for callback in ["close", "classify"] {
        let io = listening_device();
        io.replace_on.set(Some(callback));
        io.listener().closed(4001, "", Some(&"paused")).unwrap();
        assert_eq!(io.take(), ["abort", "reset"]);
        assert_eq!(io.ops.timers.delay(Timer::Reconnect), None);
    }
}

#[test]
fn policy_skips_unwatched_storage_and_rechecks_after_notification() {
    let io = listening_device();
    let policy = || crate::realtime::Notification::Policy(Default::default(), Default::default());
    io.listener().notify(policy()).unwrap();
    io.links.change(&io, Change::Storage(true)).unwrap();
    io.replace_on.set(Some("storage"));
    io.listener().notify(policy()).unwrap();
    assert_eq!(io.take(), ["policy", "storage", "abort", "reset"]);
}

#[derive(Default)]
struct Controller(Rc<Cell<bool>>);
impl Abort for Controller {
    type Signal = Rc<Cell<bool>>;
    fn signal(&self) -> Self::Signal {
        self.0.clone()
    }
    fn abort(&self) {
        self.0.set(true);
    }
}

#[test]
fn cancellation_rotates_only_the_restartable_group() {
    let groups = Lifetimes::<Rc<Device>, Controller>::default();
    let auto = groups.signal();
    let history = groups.history();
    let replica = groups.replica();
    groups.cancel_auto();
    assert!(auto.get());
    assert!(!groups.signal().get());
    assert!(!history.signal().get());
    groups.cancel_history();
    assert!(history.signal().get());
    assert!(!groups.history().signal().get());
    assert!(!replica.signal().get());
    groups.cancel_replica();
    assert!(replica.signal().get());
    assert!(groups.replica().signal().get());
    assert!(!groups.history().signal().get());
    assert!(!groups.signal().get());
}

#[test]
fn storage_restoration_can_replace_the_watch_list_before_presence_is_sent() {
    let io = listening_device();
    io.links.change(&io, Change::Storage(true)).unwrap();
    io.links
        .change(&io, Change::Presence(Some(vec!["old".into()])))
        .unwrap();
    io.watch_on_storage.replace(Some(vec!["new".into()]));
    io.links
        .ensure(&io.ops, &io)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(
        io.take(),
        [
            "connecting",
            "token",
            "open",
            "storage",
            "watch new",
            "live",
            "ready"
        ]
    );
    io.links.stop(&io).unwrap();
}

#[test]
fn policy_notifications_follow_the_current_storage_subscription() {
    let io = listening_device();
    io.links
        .ensure(&io.ops, &io)
        .now_or_never()
        .unwrap()
        .unwrap();
    io.take();
    for enabled in [true, false] {
        for _ in 0..2 {
            io.links.change(&io, Change::Storage(enabled)).unwrap();
        }
        io.listener()
            .notify(crate::realtime::Notification::Policy(
                Default::default(),
                Default::default(),
            ))
            .unwrap();
    }
    assert_eq!(io.storage_attached.take(), [true, false]);
    assert_eq!(
        io.take(),
        ["storage", "storage", "policy", "unwatch storage", "policy"]
    );
    io.links.stop(&io).unwrap();
}

#[test]
fn a_transport_error_and_repeated_close_schedule_one_reconnect() {
    for error_first in [false, true] {
        let io = listening_device();
        io.links
            .ensure(&io.ops, &io)
            .now_or_never()
            .unwrap()
            .unwrap();
        io.take();
        let old = io.listener();
        if error_first {
            old.error(&"closed").unwrap();
        }
        old.closed(1006, "", None).unwrap();
        old.closed(1006, "", None).unwrap();
        assert_eq!(io.take(), ["abort", "reset", "close", "reconnecting"]);
        assert_eq!(io.ops.timers.delay(Timer::Reconnect), Some(10.));
        io.ops.timers.set(&io, Timer::Reconnect, None);
        io.links
            .ensure(&io.ops, &io)
            .now_or_never()
            .unwrap()
            .unwrap();
        assert_eq!(io.take(), ["connecting", "token", "open", "live", "ready"]);
        assert_eq!(io.ops.timers.delay(Timer::Reconnect), None);
        io.links.stop(&io).unwrap();
    }
}

#[test]
fn a_closed_socket_during_watch_restores_the_subscription_without_reporting_an_error() {
    let io = listening_device();
    io.links
        .change(&io, Change::Presence(Some(vec![])))
        .unwrap();
    io.fail_send.set(Some("closed"));
    io.links
        .ensure(&io.ops, &io)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(
        io.take(),
        ["connecting", "token", "open", "watch ", "live", "ready"]
    );
    io.links.disconnected(&io.ops, &io).unwrap();
    io.take();
    io.links
        .resume(&io.ops, &io)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(
        io.take(),
        ["connecting", "token", "open", "watch ", "live", "ready"]
    );
    io.links.stop(&io).unwrap();
}

#[test]
fn store_change_during_each_handshake_stage_discards_the_attempt_and_allows_retry() {
    for stage in ["token", "cursor", "open", "initialize"] {
        let (ops, links, io) = setup();
        let gate = match stage {
            "token" => &io.token_gate,
            "cursor" => &io.cursor_gate,
            "open" => &io.open_gate,
            _ => &io.init_gate,
        };
        gate.close();
        let mut opening = Box::pin(links.ensure(&ops, &io));
        assert!(opening.as_mut().now_or_never().is_none());
        ops.change_store();
        gate.open();
        opening.now_or_never().unwrap().unwrap();
        let events = io.take();
        assert!(
            events
                .iter()
                .any(|e| e == "Sync store changed during connection."),
            "{stage}: {events:?}"
        );
        assert!(!events.iter().any(|e| e == "live" || e == "ready"));
        let opened = usize::from(matches!(stage, "open" | "initialize"));
        assert_eq!(events.iter().filter(|e| *e == "open").count(), opened);
        assert_eq!(events.iter().filter(|e| *e == "close").count(), opened);
        assert!(links.session().is_none());
        assert!(ops.timers.delay(Timer::Reconnect).is_some());
        links.resume(&ops, &io).now_or_never().unwrap().unwrap();
        assert!(links.session().is_some());
        assert!(io.take().iter().any(|e| e == "ready"));
        links.stop(&io).unwrap();
    }
}

#[test]
fn a_retired_handshake_failure_cannot_pause_a_replacement_or_prevent_its_joiner_from_connecting() {
    for join in [false, true] {
        let (ops, links, io) = setup();
        io.token_gate.close();
        let mut old = Box::pin(links.ensure(&ops, &io));
        assert!(old.as_mut().now_or_never().is_none());
        ops.change_store();
        let mut next = Box::pin(links.resume(&ops, &io));
        if join {
            assert!(next.as_mut().now_or_never().is_none());
            assert!(io.log.borrow().iter().any(|e| e == "abort"));
        }
        io.credential_error.set(Some("paused"));
        io.token_gate.open();
        old.now_or_never().unwrap().unwrap();
        next.now_or_never().unwrap().unwrap();
        assert!(!io.stopped.get());
        assert!(links.session().is_some());
        assert_eq!(io.log.borrow().iter().filter(|e| *e == "token").count(), 2);
        assert!(io.log.borrow().iter().any(|e| e == "ready"));
        assert!(!ops.timers.armed(Timer::Reconnect));
    }
}

#[test]
fn listeners_from_a_detached_store_are_ignored_before_the_next_handshake() {
    let io = listening_device();
    let old = io.listener();
    io.ops.change_store();
    old.notify(crate::realtime::Notification::Cursor(2))
        .unwrap();
    old.closed(4001, "", Some(&"paused")).unwrap();
    assert!(io.log.borrow().is_empty());
    assert!(!io.stopped.get());
}

#[test]
fn a_failed_subscription_cannot_pause_the_vault_replaced_by_classification() {
    let io = listening_device();
    io.links
        .ensure(&io.ops, &io)
        .now_or_never()
        .unwrap()
        .unwrap();
    io.take();
    io.replace_on.set(Some("classify"));
    io.fail_send.set(Some("paused"));
    io.links.change(&io, Change::Storage(true)).unwrap();
    assert!(!io.stopped.get());
}

#[test]
fn unnegotiated_sockets_cannot_serve_shared_or_isolated_work() {
    let (ops, links, io) = setup();
    io.missing_hello.set(true);
    links.ensure(&ops, &io).now_or_never().unwrap().unwrap();
    assert!(links.session().is_none());
    let log = io.take();
    assert!(log.iter().any(|e| e == "close"));
    assert!(!log.iter().any(|e| e == "ready"));
    for replica in [true, false] {
        assert_eq!(
            isolated(
                &io,
                &ops.watch_store(),
                async || Ok(0),
                replica,
                async |_| -> Result { panic!("unnegotiated session used") }
            )
            .now_or_never(),
            Some(Err("closed"))
        );
        assert_eq!(io.take(), ["token", "open", "close"]);
    }
}

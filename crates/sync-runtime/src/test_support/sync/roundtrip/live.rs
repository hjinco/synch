//! Run a connected sync batch with real encrypted pushes, pulls and targeted recovery.
//! Tests fire scheduler timers explicitly so retries never depend on wall time.
mod admission;
mod application;
mod connection;
mod failures;
mod sessions;
use super::*;
use crate::scheduler::{
    self, Clock, Timer,
    errors::{FailureHost, Kind, Stopped},
};

pub(super) const REPLY_LOST: &str = "reply lost";
const UPLOAD_FAILED: &str = "upload failed";
const COMMIT_FAILED: &str = "commit failed";

#[derive(Default)]
pub(super) struct Network {
    blocks: RefCell<Option<crate::application::blocks::tests::Client>>,
    pub(super) limit: Cell<Option<u64>>,
    fail_credentials: Cell<Option<&'static str>>,
    fail_pull: Cell<Option<&'static str>>,
    pub(super) quota_exceeded: Cell<bool>,
    pub(super) fail_upload: Cell<Option<&'static str>>,
    pub(super) fail_commit: Cell<bool>,
    pub(super) lose_reply: Cell<bool>,
    callback: RefCell<Option<Callback>>,
    opens: Cell<usize>,
    offline: Cell<bool>,
    ready: Cell<bool>,
    deferred: Cell<bool>,
    events: RefCell<Vec<String>>,
    unblock: Gate,
    pub(super) notices: Cell<usize>,
    pub(super) fail_notice: Cell<bool>,
    initializing: Gate,
    last_socket: RefCell<Option<Rc<replica::Server>>>,
    fail_unblock: Cell<bool>,
    interval: Cell<f64>,
    polling: Cell<bool>,
    scanning: Gate,
    fail_scan: Cell<bool>,
    pub(super) invalidate_listing: Cell<Option<bool>>,
    fail_report: Cell<bool>,
    errors: RefCell<Vec<String>>,
}

struct Callback {
    on: &'static str,
    run: Box<dyn FnOnce()>,
}

impl Network {
    pub(super) async fn listing(&self) -> Result<()> {
        self.events.borrow_mut().push("scan".into());
        self.scanning.wait().await;
        if self.fail_scan.take() {
            return Err("scan failed".into());
        }
        Ok(())
    }

    pub(super) fn callback(&self, name: &str) {
        let callback = self.callback.borrow_mut().take_if(|c| c.on == name);
        if let Some(callback) = callback {
            (callback.run)();
        }
    }

    pub(super) fn notify_blocked(&self) -> Result<()> {
        self.notices.set(self.notices.get() + 1);
        if self.fail_notice.take() {
            return Err("notification failed".into());
        }
        Ok(())
    }
    pub(super) fn upload(&self) -> Result<()> {
        if let Some(error) = self.fail_upload.take() {
            return Err(error.into());
        }
        Ok(())
    }
    pub(super) fn commit(&self) -> Result<()> {
        if self.fail_commit.replace(false) {
            return Err(COMMIT_FAILED.into());
        }
        Ok(())
    }
}

impl Device {
    // Poll once inside the callback, just as a JS caller starts a promise.
    // Finish after the callback returns so the original socket can be released.
    fn during_callback<T: 'static>(
        self: &Rc<Self>,
        on: &'static str,
        action: impl AsyncFnOnce(Rc<Self>) -> T + 'static,
    ) -> impl Future<Output = T> {
        let pending = Rc::new(RefCell::new(None));
        let result = pending.clone();
        let device = Rc::downgrade(self);
        self.live.callback.replace(Some(Callback {
            on,
            run: Box::new(move || {
                let mut work = Box::pin(action(device.upgrade().unwrap()));
                let ready = work.as_mut().now_or_never();
                result.replace(Some(async move {
                    match ready {
                        Some(value) => value,
                        None => work.await,
                    }
                }));
            }),
        }));
        async move { pending.take().expect("callback never ran").await }
    }

    pub(super) async fn with_history<O>(
        &self,
        socket: &Rc<replica::Server>,
        work: impl AsyncFnOnce(Rc<replica::Server>) -> Result<O>,
    ) -> Result<O> {
        self.engine
            .with_history(
                self,
                |lifetime| replica::Session::new(&self.engine, socket, lifetime),
                work,
            )
            .await
    }

    fn replica_session(&self, socket: &Rc<replica::Server>) -> replica::Session {
        replica::Session::new(&self.engine, socket, self.session.connections.replica())
    }

    async fn retry_after(&self, delay_ms: f64) {
        assert_eq!(
            self.engine.core.scheduler.timers.delay(Timer::SyncRetry),
            Some(delay_ms)
        );
        self.engine
            .tick(
                self,
                self.engine.core.scheduler.timers.tick(Timer::SyncRetry),
            )
            .await
            .unwrap();
    }

    pub(super) async fn start_connected(&self) -> Result<()> {
        self.engine.start(self).await?;
        self.finish_connection().await
    }

    pub(crate) async fn sync(&self) -> Result<()> {
        let ops = &self.engine.core;
        if !ops.scheduler.active() {
            self.start_connected().await?;
        }
        if !ops.scheduler.sync_now(self).await? {
            return Err("sync did not drain".into());
        }
        Ok(())
    }
}

impl Clock for Device {
    fn schedule(&self, _: scheduler::Tick) -> scheduler::CancelTimer {
        Box::new(|| {})
    }
}
impl scheduler::Control for Device {
    type Error = String;
    fn interval_ms(&self) -> f64 {
        self.live.interval.get()
    }
    fn defer(&self) -> bool {
        self.live.deferred.get()
    }
    fn scheduled(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn idle(&self) -> Result<()> {
        self.live.events.borrow_mut().push("idle".into());
        Ok(())
    }
    fn polling(&self) -> bool {
        self.live.polling.get()
    }
    fn ready_to_poll(&self) -> bool {
        self.engine.store().is_some()
    }

    fn changed(&self) {
        self.live.events.borrow_mut().push("changed".into());
        self.engine.core.scheduler.notify_local(self).unwrap();
    }
    fn scan_error(&self, error: String) {
        panic!("{error}")
    }
}
impl FailureHost<String> for Device {
    fn classify(&self, error: &String) -> Result<Option<Kind>> {
        match error.as_str() {
            UPLOAD_FAILED
            | COMMIT_FAILED
            | REPLY_LOST
            | "offline"
            | "notification failed"
            | "unblock failed"
            | "unresolved stale revision" => Ok(None),
            "rules changed" => Ok(Some(Kind::Rules)),
            "history" | "behind" | "cursor_ahead_of_server" => Ok(Some(Kind::History)),
            "closed" => Ok(Some(Kind::Connection)),
            "paused" => Ok(Some(Kind::Paused)),
            _ => serde_json::from_str::<Waiting>(error)
                .map(|waiting| Some(Kind::Dependencies(waiting.dependencies)))
                .map_err(|_| error.clone()),
        }
    }
    fn stop_active(&self) -> Result<bool> {
        self.engine.stop_if_active(self)
    }
    fn surface(&self, error: &String) -> Result<()> {
        self.live.errors.borrow_mut().push(error.clone());
        self.live.callback("error");
        Ok(())
    }
    fn stopped(&self, reason: Stopped<'_, String>) -> Result<()> {
        let name = match reason {
            Stopped::Error(stop, _) => stop.name(),
            Stopped::Quota => "storage_quota_exceeded",
        };
        self.live.events.borrow_mut().push(name.into());
        Ok(())
    }
    fn unavailable(&self, _: &String) -> Result<()> {
        unreachable!()
    }
}
use crate::application::activity;
impl activity::Host<Rc<Vault>> for Device {
    type Error = String;
    async fn counts(&self, _: &Rc<Vault>) -> Result<sync_vault_store::Progress> {
        Ok(Default::default())
    }
    fn publish(&self, _: activity::Snapshot) -> Result<()> {
        Ok(())
    }
}
impl crate::application::TransferHost for Device {
    type Store = Rc<Vault>;
    type Files<'a> = &'a Device;
    type Workspace = Vault;
    fn runtime(&self) -> &Rc<SyncRuntime<Rc<replica::Server>, Rc<Vault>>> {
        &self.engine
    }
    fn files(&self) -> &Device {
        self
    }
    fn progress(&self) -> &impl activity::Host<Self::Store, Error = String> {
        self
    }
    fn scheduled_transfer(&self, socket: &Rc<replica::Server>, kind: activity::Kind) -> Result<()> {
        match kind {
            activity::Kind::Pull => {
                self.record_work("pull", socket);
                if let Some(error) = self.live.fail_pull.take() {
                    return Err(error.into());
                }
            }
            activity::Kind::Push => self.record_work("push", socket),
            activity::Kind::Local => unreachable!(),
        }
        Ok(())
    }
    fn pull_workspace(
        &self,
        store: Rc<Vault>,
        policy: operations::FileOperation<Self::Files<'_>>,
        _: &Rc<replica::Server>,
        _: u64,
    ) -> (impl std::borrow::Borrow<Vault>, Options) {
        store.selection.check.replace(Some(policy.selection()));
        (
            store,
            Options {
                atomic_writes: false,
                check_exclusions: !self.disk().hidden.is_empty(),
                ..options()
            },
        )
    }
    fn upload_limits(&self, _: &Rc<replica::Server>) -> (u64, Option<usize>) {
        (self.live.limit.get().unwrap_or(1_000_000), None)
    }
    async fn upload_vault(&self) -> Result<String> {
        self.vault.gates.authorizing.wait().await;
        Ok(VAULT_ID.into())
    }
    fn open_upload<'a>(
        &'a self,
        socket: &'a Rc<replica::Server>,
        _upload: crate::application::Upload<Self::Store, Self::Files<'a>>,
    ) -> Result<impl adapter::Host<Error = String> + 'a> {
        Ok(upload::Session {
            device: self,
            live: Some(socket.clone()),
            writer: self.disk(),
        })
    }
    async fn quota_exceeded(&self) -> Result<()> {
        self.live.events.borrow_mut().push("quota".into());
        Ok(())
    }
    fn stale_revision(&self) -> String {
        "unresolved stale revision".into()
    }
}
impl scheduler::Runtime for Device {
    fn retry(&self, retry: scheduler::Retry) -> Result<()> {
        assert_eq!(
            self.engine.core.scheduler.timers.delay(Timer::SyncRetry),
            Some(retry.delay_ms)
        );
        self.live.callback("retry");
        Ok(())
    }
}

#[test]
fn staged_retry_checks_the_latest_encrypted_size_limit() {
    async {
        let (a, _) = pair();
        a.sync().await.unwrap();
        a.edit(PATH, "data").await;
        let id = a.vault.owner(PATH).await.unwrap().unwrap().entry_id;
        let size = crate::crypto::encrypted_blob_size(4) as u64;
        a.live.limit.set(Some(size));
        let ops = &a.engine.core;

        a.live.fail_upload.set(Some(UPLOAD_FAILED));
        ops.scheduler.push_due(&a).await.unwrap();
        assert_eq!(a.live.errors.take(), [UPLOAD_FAILED]);
        assert_eq!(a.remote.uploads.get(), 1);
        assert!(a.remote.blobs.borrow().is_empty());

        a.live.fail_commit.set(true);
        a.retry_after(1000.).await;
        assert_eq!(a.live.errors.take(), [COMMIT_FAILED]);
        assert_eq!(a.remote.uploads.get(), 2);
        assert_eq!(
            a.remote.blobs.borrow().values().next().unwrap().len() as u64,
            size
        );

        a.live.limit.set(Some(size - 1));
        ops.scheduler.push_due(&a).await.unwrap();
        assert_eq!(a.remote.cursor.get(), 0);
        a.retry_after(2000.).await;
        let dirty = &a.disk().state(&id)["dirty"];
        assert_eq!(dirty["status"], "blocked");
        assert_eq!(dirty["blockedReason"], "file_too_large");
        assert_eq!(dirty["blockedEncryptedSizeBytes"], size);
        assert_eq!(dirty["blockedMaxFileSizeBytes"], size - 1);
        assert!(a.disk().cached.borrow().is_empty());
        assert_eq!(a.remote.uploads.get(), 2);
        assert_eq!(a.remote.cursor.get(), 0);
        assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn reconnect_drains_queued_download_and_upload_without_a_second_retry_timer() {
    async {
        let (a, b) = pair();
        a.sync().await.unwrap();
        let ops = &a.engine.core;
        a.engine.links.disconnected(&ops.scheduler, &a).unwrap();
        a.live.offline.set(true);
        a.edit(PATH, "offline edit").await;
        b.edit("other.md", "remote edit").await;
        b.sync().await.unwrap();
        ops.scheduler.push_due(&a).await.unwrap();
        ops.scheduler.request_pull(&a).await.unwrap();
        assert_eq!(a.remote.uploads.get(), 1);
        assert_eq!(a.disk().text("other.md"), None);
        assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));

        a.live.offline.set(false);
        a.fire_reconnect().await;
        assert_eq!(a.disk().text("other.md").as_deref(), Some("remote edit"));
        assert_eq!(a.remote.uploads.get(), 2);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        assert!(ops.scheduler.schedule.borrow().status().live_and_idle);
        b.sync().await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("offline edit"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn lost_commit_reply_retries_the_same_mutation_without_uploading_again() {
    async {
        let (a, b) = pair();
        a.sync().await.unwrap();
        a.edit(PATH, "retry me").await;
        let id = a
            .engine
            .entry_id_for_path(PATH.into())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            a.engine
                .path_for_entry(id.clone())
                .await
                .unwrap()
                .as_deref(),
            Some(PATH)
        );
        let mutation = a.disk().state(&id)["dirty"]["mutationId"].clone();
        a.remote
            .expected_bases
            .borrow_mut()
            .insert(id.clone(), [0, 0].into());
        a.live.lose_reply.set(true);
        a.engine.core.scheduler.push_due(&a).await.unwrap();
        assert_eq!(a.live.errors.take(), [REPLY_LOST]);
        assert!(
            a.remote
                .receipts
                .borrow()
                .contains_key(mutation.as_str().unwrap())
        );
        assert_eq!(a.vault.cursor.get(), 0);
        assert!(a.engine.has_pending_mutations().await.unwrap());
        assert_eq!(a.disk().state(&id)["dirty"]["mutationId"], mutation);
        a.retry_after(1000.).await;
        assert!(!a.engine.core.scheduler.timers.armed(Timer::SyncRetry));
        assert!(a.remote.expected_bases.borrow()[&id].is_empty());
        assert_eq!(a.remote.receipts.borrow().len(), 1);
        assert_eq!(a.remote.uploads.get(), 1);
        assert_eq!(a.remote.cursor.get(), 1);
        assert_eq!(a.vault.cursor.get(), 1);
        assert!(!a.engine.has_pending_mutations().await.unwrap());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("retry me"));
    }
    .now_or_never()
    .unwrap()
}

impl crate::application::blocks::Session for Device {
    async fn open_block(
        &self,
        _: Rc<replica::Server>,
        _: operations::FileOperation<&Device>,
        _: bool,
    ) -> Result<(
        sync_content::v3::Id,
        impl crate::application::blocks::Host<Error = String>,
    )> {
        let host = self
            .live
            .blocks
            .borrow()
            .clone()
            .ok_or("unexpected v3 operation")?;
        Ok((
            "00000000-0000-4000-8000-000000000001".parse().unwrap(),
            host,
        ))
    }
}

#[test]
fn negotiated_session_drains_block_queue_and_persists_pull_cursor() {
    async {
        let (a, _) = pair();
        let reader = crate::application::blocks::tests::Client::scheduled_reader();
        a.live.blocks.replace(Some(reader.clone()));
        a.engine.start(&a).await.unwrap();
        assert!(a.engine.core.scheduler.sync_now(&a).await.unwrap());
        assert_eq!(reader.received(), b"from scheduler");
        assert_eq!(a.cursor(), 33);
        assert!(a.live.events.borrow().iter().any(|e| e == "push"));
    }
    .now_or_never()
    .unwrap()
}

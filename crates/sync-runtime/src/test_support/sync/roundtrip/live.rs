//! Run a connected sync batch with real encrypted pushes, pulls and targeted recovery.
//! Tests fire scheduler timers explicitly so retries never depend on wall time.
use super::*;
use crate::scheduler::{
    self, Control, Timer,
    errors::{FailureHost, Kind, Stopped},
};

pub(super) const REPLY_LOST: &str = "reply lost";
const UPLOAD_FAILED: &str = "upload failed";
const COMMIT_FAILED: &str = "commit failed";

#[derive(Default)]
pub(super) struct Network {
    pub(super) limit: Cell<Option<u64>>,
    fail_upload: Cell<bool>,
    fail_commit: Cell<bool>,
    pub(super) lose_reply: Cell<bool>,
    retry: Cell<Option<f64>>,
    reconnect: Cell<Option<f64>>,
    errors: RefCell<Vec<String>>,
}

impl Network {
    pub(super) fn upload(&self) -> Result<()> {
        if self.fail_upload.replace(false) {
            return Err(UPLOAD_FAILED.into());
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
    async fn retry_after(&self, delay_ms: f64) {
        assert_eq!(self.live.retry.take(), Some(delay_ms));
        self.engine.core.retry_due(self).await.unwrap();
    }

    pub(crate) async fn sync(&self) -> Result<()> {
        let ops = &self.engine.core;
        {
            let mut schedule = ops.schedule.borrow_mut();
            if !schedule.active() {
                schedule.start().map_err(str::to_owned)?;
                schedule.dispatch(scheduler::Event::Connected);
            }
        }
        if !ops.sync_now(self).await? {
            return Err("sync did not drain".into());
        }
        Ok(())
    }
}

impl scheduler::Control for Device {
    type Error = String;
    fn armed(&self, t: Timer) -> bool {
        match t {
            Timer::SyncRetry => self.live.retry.get().is_some(),
            Timer::Reconnect => self.live.reconnect.get().is_some(),
            Timer::Push | Timer::Poll => false,
        }
    }
    fn timer(&self, t: Timer, delay: Option<f64>) {
        match t {
            Timer::SyncRetry => self.live.retry.set(delay),
            Timer::Reconnect => self.live.reconnect.set(delay),
            Timer::Push | Timer::Poll => assert!(delay.is_none(), "unexpected timer {t:?}"),
        }
    }
    fn defer(&self) -> bool {
        false
    }
    fn scheduled(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn idle(&self) -> Result<()> {
        Ok(())
    }
    fn polling(&self) -> bool {
        false
    }
    fn ready_to_poll(&self) -> bool {
        false
    }
    async fn scan(&self) -> Result<scheduler::lifecycle::Changes> {
        unreachable!()
    }
    fn changed(&self) {
        unreachable!()
    }
    fn scan_error(&self, error: String) {
        panic!("{error}")
    }
}
impl FailureHost<String> for Device {
    fn classify(&self, error: &String) -> Result<Option<Kind>> {
        match error.as_str() {
            UPLOAD_FAILED | COMMIT_FAILED | REPLY_LOST => Ok(None),
            _ => Err(error.clone()),
        }
    }
    fn stop_active(&self) -> Result<bool> {
        unreachable!()
    }
    fn surface(&self, error: &String) -> Result<()> {
        self.live.errors.borrow_mut().push(error.clone());
        Ok(())
    }
    fn stopped(&self, _: Stopped<'_, String>) -> Result<()> {
        unreachable!()
    }
    fn unavailable(&self, _: &String) -> Result<()> {
        unreachable!()
    }
}
impl scheduler::Driver for Device {
    type Session = ();
    async fn connect(&self) -> Result<Option<()>> {
        Ok((!self.armed(Timer::Reconnect)).then_some(()))
    }
    async fn pull(&self, _: &()) -> Result<()> {
        self.pull(PullMode::Scheduled).await
    }
    async fn push(&self, _: &(), _: u64, priority: Vec<String>) -> Result<scheduler::PushResult> {
        self.push_priority(priority).await
    }
    async fn quota(&self) -> Result<()> {
        unreachable!()
    }
    async fn base(&self, id: &str) -> Result<Option<u64>> {
        Ok(self.vault.dirty(id).await?.map(|m| m.base_revision))
    }
    async fn deferred(&self, id: &str) -> Result<bool> {
        Ok(self.vault.lookup_markers(&[id.into()]).await?[0].is_some())
    }
    async fn recover(&self, _: &(), ids: Vec<String>) -> Result<()> {
        self.pull(PullMode::Recover(ids)).await
    }
    fn stale(&self) -> String {
        "unresolved stale revision".into()
    }
}
impl scheduler::Runtime for Device {
    fn priority(&self, _: &String) -> Result<Option<Vec<String>>> {
        Ok(None)
    }
    fn retry(&self, retry: scheduler::Retry) -> Result<()> {
        assert_eq!(self.live.retry.get(), Some(retry.delay_ms));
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

        a.live.fail_upload.set(true);
        ops.push_due(&a).await.unwrap();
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
        ops.push_due(&a).await.unwrap();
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
        assert!(!a.armed(Timer::SyncRetry));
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
        let run = ops.schedule.borrow().status().generation;
        let (delay, _) = ops
            .schedule
            .borrow_mut()
            .reconnect(run, 500., 30000.)
            .unwrap();
        a.timer(Timer::Reconnect, Some(delay));
        a.edit(PATH, "offline edit").await;
        b.edit("other.md", "remote edit").await;
        b.sync().await.unwrap();
        ops.push_due(&a).await.unwrap();
        ops.request_pull(&a).await.unwrap();
        assert_eq!(a.remote.uploads.get(), 1);
        assert_eq!(a.disk().text("other.md"), None);
        assert!(!a.armed(Timer::SyncRetry));

        assert_eq!(a.live.reconnect.take(), Some(500.));
        ops.schedule
            .borrow_mut()
            .dispatch(scheduler::Event::Connected);
        ops.connected(&a).await.unwrap();
        assert_eq!(a.disk().text("other.md").as_deref(), Some("remote edit"));
        assert_eq!(a.remote.uploads.get(), 2);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        assert!(ops.schedule.borrow().status().live_and_idle);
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
        let id = a.vault.owner(PATH).await.unwrap().unwrap().entry_id;
        let mutation = a.disk().state(&id)["dirty"]["mutationId"].clone();
        a.remote
            .expected_bases
            .borrow_mut()
            .insert(id.clone(), [0, 0].into());
        a.live.lose_reply.set(true);
        a.engine.core.push_due(&a).await.unwrap();
        assert_eq!(a.live.errors.take(), [REPLY_LOST]);
        assert!(
            a.remote
                .receipts
                .borrow()
                .contains_key(mutation.as_str().unwrap())
        );
        assert_eq!(a.vault.cursor.get(), 0);
        assert!(store::has_local_changes(a.disk().tables()).await.unwrap());
        assert_eq!(a.disk().state(&id)["dirty"]["mutationId"], mutation);
        a.retry_after(1000.).await;
        assert!(!a.armed(Timer::SyncRetry));
        assert!(a.remote.expected_bases.borrow()[&id].is_empty());
        assert_eq!(a.remote.receipts.borrow().len(), 1);
        assert_eq!(a.remote.uploads.get(), 1);
        assert_eq!(a.remote.cursor.get(), 1);
        assert_eq!(a.vault.cursor.get(), 1);
        assert!(!store::has_local_changes(a.disk().tables()).await.unwrap());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("retry me"));
    }
    .now_or_never()
    .unwrap()
}

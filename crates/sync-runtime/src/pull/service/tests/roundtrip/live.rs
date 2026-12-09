//! Run a connected sync batch with real encrypted pushes, pulls and targeted recovery.
//! Tests drive the batch directly and fail on unexpected timers or transport errors.
use super::*;
use crate::scheduler::{
    self, Timer,
    errors::{FailureHost, Kind, Stopped},
};

impl Device {
    pub(super) async fn sync(&self) -> Result<()> {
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
    fn armed(&self, _: Timer) -> bool {
        false
    }
    fn timer(&self, t: Timer, delay: Option<f64>) {
        assert!(delay.is_none(), "unexpected timer {t:?}")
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
        Err(error.clone())
    }
    fn stop_active(&self) -> Result<bool> {
        unreachable!()
    }
    fn surface(&self, _: &String) -> Result<()> {
        unreachable!()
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
        Ok(Some(()))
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
        unreachable!()
    }
    fn retry(&self, _: scheduler::Retry) -> Result<()> {
        unreachable!()
    }
}

//! Serialize selection saves and reconcile only the latest visible rules.
use super::{ApplicationHost, Event, Source, SyncRuntime};
use crate::{
    SessionStore,
    driver::{Timer, connection::Socket, queue::SerialQueue},
    execution::OnDrop,
    session::{RulesHost, ScanResult},
};
use std::cell::Cell;

#[derive(Default)]
pub(super) struct RuleUpdates {
    saves: SerialQueue,
    pub(super) updates: SerialQueue,
    latest: Cell<u64>,
    revision: Cell<u64>,
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    /// Call synchronously when the saved selection becomes visible to readers.
    pub fn rules_changed(&self) {
        let rules = &self.cycles.rules;
        rules.revision.set(rules.revision.get().wrapping_add(1));
        self.session.scheduler.set_rules_pending(true);
        self.session.scheduler.timers.cancel(Timer::Periodic);
        self.cycles.scans.forget();
        self.session.invalidate();
    }

    /// Saves can proceed while an older update waits for transfers. Only the latest
    /// save drains the pending selection, even if that save made no further change.
    pub async fn update_device_file_rules(
        &self,
        h: &impl ApplicationHost<S>,
        save: impl Future<Output = Result<bool, S::Error>>,
    ) -> Result<(), S::Error> {
        let state = &self.cycles;
        let epoch = state.epoch.get();
        let rules = &state.rules;
        let id = rules.latest.get().wrapping_add(1);
        rules.latest.set(id);
        let update = rules.updates.reserve();
        let _finish = OnDrop(|| {
            if rules.latest.get() == id {
                self.session.scheduler.set_rules_pending(false);
                self.schedule_periodic(h);
            }
        });
        let saved = rules
            .saves
            .submit(|| async {
                h.yield_turn().await;
                let before = rules.revision.get();
                if !save.await? && before != rules.revision.get() {
                    self.session.scheduler.set_rules_pending(false);
                }
                Ok(())
            })
            .await;
        update.enter().await;
        let current = || state.current(epoch) && rules.latest.get() == id;
        // A later edit supersedes the rescan, but cannot repair a failed
        // settings write. Report each failed save while the session is active.
        if let Err(error) = saved {
            if state.current(epoch) {
                h.failure(error, "file_rule_update").await?;
            }
            return Ok(());
        }
        let result = async {
            if !current()
                || !self.session.scheduler.rules_pending()
                || !self.can_sync(h, epoch)
                || self.store().is_none()
            {
                return Ok(());
            }
            let revision = rules.revision.get();
            self.wait_periodic().await?;
            if !current() {
                return Ok(());
            }
            self.session.scheduler.flush_and_wait(h).await?;
            if !current() {
                return Ok(());
            }
            let scan = self.scan_cycle(h, Source::LocalChange).await?;
            if !self.can_sync(h, epoch) || rules.revision.get() != revision {
                return Ok(());
            }
            self.session.scheduler.refresh_polling(h);
            if !current() || rules.revision.get() != revision {
                return Ok(());
            }
            self.session.scheduler.set_rules_pending(false);
            self.sync_selection(h, epoch, &scan).await
        }
        .await;
        match result {
            Err(e) if current() => h.failure(e, "file_rule_update").await,
            _ => Ok(()),
        }
    }

    async fn sync_selection(
        &self,
        h: &impl ApplicationHost<S>,
        epoch: u64,
        scan: &ScanResult,
    ) -> Result<(), S::Error> {
        if self.session.scheduler.sync_now(h).await?
            && self.cycles.current(epoch)
            && self.scan_complete(scan)
        {
            h.report(Event::SyncCompleted {
                source: Source::LocalChange,
            })?;
        }
        Ok(())
    }

    pub async fn reconcile_after_file_rule_change<H>(
        &self,
        h: &H,
        retry: impl FnOnce() -> Result<(), S::Error>,
    ) -> Result<(), S::Error>
    where
        H: ApplicationHost<S> + RulesHost<Error = S::Error>,
    {
        // Vault settings use a separate save path from ordinary file rules.
        // Invalidate old admissions and the cache of deferred paths as well.
        self.session.invalidate();
        let _task = self.session.scheduler.session_task();
        let epoch = self.cycles.epoch.get();
        self.cycles.scans.forget();
        if !self.can_sync(h, epoch) || self.store().is_none() {
            return Ok(());
        }
        let current = || self.can_sync(h, epoch);
        let result = async {
            h.syncing()?;
            if !self.cycles.current(epoch) {
                return Ok(());
            }
            self.session.scheduler.refresh_polling(h);
            if !self.cycles.current(epoch) {
                return Ok(());
            }
            self.session
                .reapply(h, || {
                    if self.cycles.current(epoch) {
                        retry()?;
                    }
                    Ok(())
                })
                .await?;
            if !current() {
                return Ok(());
            }
            let periodic = h.interval_ms() > 0.;
            if !self.cycles.current(epoch) {
                return Ok(());
            }
            if periodic {
                return self.sync_now(h).await;
            }
            let scan = self.scan_cycle(h, Source::LocalChange).await?;
            if current() {
                self.sync_selection(h, epoch, &scan).await?;
            }
            Ok(())
        }
        .await;
        if let Err(e) = result
            && self.cycles.current(epoch)
        {
            h.failure(e, "file_rule_update").await?;
        }
        Ok(())
    }
}

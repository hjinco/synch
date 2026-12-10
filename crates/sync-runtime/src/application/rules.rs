use super::*;
use crate::scheduler::Timer;

#[derive(Default)]
pub(super) struct RuleUpdates {
    saves: SerialQueue,
    pub(super) updates: SerialQueue,
    latest: Cell<u64>,
    revision: Cell<u64>,
    pub(super) pending: Cell<bool>,
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub fn defer_transfers(&self, h: &impl ApplicationHost<S>) -> bool {
        self.session.rules.pending.get() || h.interval_ms() > 0.
    }

    /// Call synchronously when the saved selection becomes visible to readers.
    pub fn rules_changed(&self, h: &impl ApplicationHost<S>) {
        let rules = &self.session.rules;
        rules.revision.set(rules.revision.get().wrapping_add(1));
        rules.pending.set(true);
        h.timer(Timer::Periodic, None);
        self.session.forget_scans();
        self.core.invalidate();
    }

    /// Saves can proceed while an older update waits for transfers. Only the latest
    /// save drains the pending selection, even if that save made no further change.
    pub async fn update_device_file_rules(
        &self,
        h: &impl ApplicationHost<S>,
        save: impl Future<Output = Result<bool, S::Error>>,
    ) -> Result<(), S::Error> {
        let state = &self.session;
        let epoch = state.epoch.get();
        let rules = &state.rules;
        let id = rules.latest.get().wrapping_add(1);
        rules.latest.set(id);
        let update = rules.updates.reserve();
        let saved = rules
            .saves
            .submit(|| async {
                h.yield_turn().await;
                let before = rules.revision.get();
                if !save.await? && before != rules.revision.get() {
                    rules.pending.set(false);
                }
                Ok(())
            })
            .await;
        update
            .run(
                false,
                async || Ok(()),
                async || {
                    let current = || state.current(epoch) && rules.latest.get() == id;
                    let result = async {
                        saved?;
                        if !current()
                            || !rules.pending.get()
                            || !h.can_sync()
                            || self.store().is_none()
                        {
                            return Ok(());
                        }
                        let revision = rules.revision.get();
                        self.wait_periodic().await?;
                        if !current() {
                            return Ok(());
                        }
                        self.core.flush_and_wait(h).await?;
                        if !current() {
                            return Ok(());
                        }
                        self.scan_cycle(h, Source::LocalChange).await?;
                        if !state.current(epoch)
                            || rules.revision.get() != revision
                            || !h.can_sync()
                        {
                            return Ok(());
                        }
                        self.core.refresh_polling(h);
                        rules.pending.set(false);
                        self.sync_selection(h, epoch).await
                    }
                    .await;
                    let reported = match result {
                        Err(e) if current() => h.failure(e, "file_rule_update").await,
                        _ => Ok(()),
                    };
                    if rules.latest.get() == id {
                        rules.pending.set(false);
                        self.schedule_periodic(h);
                    }
                    reported
                },
            )
            .await
    }

    async fn sync_selection(
        &self,
        h: &impl ApplicationHost<S>,
        epoch: u64,
    ) -> Result<(), S::Error> {
        if self.core.sync_now(h).await? && self.session.current(epoch) {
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
        H: ApplicationHost<S> + crate::operations::Runtime<Error = S::Error>,
    {
        let _task = self.core.session_task();
        let epoch = self.session.epoch.get();
        self.session.forget_scans();
        if !h.can_sync() || self.store().is_none() {
            return Ok(());
        }
        let current = || self.session.current(epoch) && h.can_sync();
        let result = async {
            self.core.refresh_polling(h);
            self.core.reapply(h, retry).await?;
            if !current() {
                return Ok(());
            }
            if h.interval_ms() > 0. {
                return self.sync_now(h).await;
            }
            self.scan_cycle(h, Source::LocalChange).await?;
            if current() {
                self.sync_selection(h, epoch).await?;
            }
            Ok(())
        }
        .await;
        if let Err(e) = result
            && self.session.current(epoch)
        {
            h.failure(e, "file_rule_update").await?;
        }
        Ok(())
    }
}

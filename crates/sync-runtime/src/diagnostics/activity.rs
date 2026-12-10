//! Only the first active remote operation publishes progress. Local work
//! postpones the whole-vault baseline until all operations have finished.
use crate::{SyncRuntime, pull::Progress, scheduler::connection::Socket, store};
use serde::Serialize;
use std::cell::RefCell;
use std::collections::BTreeMap;

pub fn percent(completed: f64, total: f64, known: bool) -> Option<f64> {
    (known && total > 0.0).then(|| (completed / total * 100.0).floor())
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Local,
    Push,
    Pull,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Snapshot {
    Vault(store::Progress),
    Transfer {
        direction: Kind,
        #[serde(flatten)]
        progress: Progress,
    },
}

#[allow(async_fn_in_trait)]
pub trait Host<T> {
    type Error;
    async fn counts(&self, store: &T) -> Result<store::Progress, Self::Error>;
    fn publish(&self, snapshot: Snapshot) -> Result<(), Self::Error>;
}

#[derive(Default)]
pub(crate) struct Activities {
    next: u64,
    refresh: u64,
    needs_counts: bool,
    active: BTreeMap<u64, (Kind, Option<Progress>)>,
}

impl Activities {
    pub(crate) fn invalidate(&mut self) {
        // Keep IDs monotonic. Late callbacks must never match a new transfer.
        self.active.clear();
        self.needs_counts = true;
        self.refresh += 1;
    }

    fn begin(&mut self, kind: Kind) -> u64 {
        self.refresh += 1;
        self.needs_counts = true;
        self.next += 1;
        self.active.insert(self.next, (kind, None));
        self.next
    }

    /// Only the latest whole-vault read may publish, and only while idle.
    fn refresh(&mut self) -> u64 {
        self.needs_counts = false;
        self.refresh += 1;
        self.refresh
    }

    fn can_publish(&self, refresh: u64) -> bool {
        self.refresh == refresh && self.active.is_empty()
    }

    fn visible(&self) -> Option<u64> {
        self.active
            .iter()
            .find(|(_, (kind, _))| *kind != Kind::Local)
            .map(|(&id, _)| id)
    }

    fn current(&self) -> Option<Snapshot> {
        let &(direction, progress) = self.active.get(&self.visible()?)?;
        Some(Snapshot::Transfer {
            direction,
            progress: progress?,
        })
    }

    fn report(&mut self, id: u64, progress: Progress) -> Option<Snapshot> {
        let (direction, last) = self.active.get_mut(&id)?;
        *last = Some(progress);
        let direction = *direction;
        (self.visible() == Some(id)).then_some(Snapshot::Transfer {
            direction,
            progress,
        })
    }
}

// A native caller can drop a suspended future. Release its place even when
// there is no executor left to refresh the vault counts.
struct Active<'a> {
    activities: &'a RefCell<Activities>,
    id: u64,
}

impl Active<'_> {
    fn finish(self) -> Option<Snapshot> {
        let activities = self.activities;
        let visible = activities.borrow().visible() == Some(self.id);
        drop(self);
        if visible {
            activities.borrow().current()
        } else {
            None
        }
    }
}

impl Drop for Active<'_> {
    fn drop(&mut self) {
        self.activities.borrow_mut().active.remove(&self.id);
    }
}

impl<S: Socket, T: Clone> SyncRuntime<S, T> {
    pub async fn refresh_device_state(
        &self,
        host: &impl Host<T, Error = S::Error>,
    ) -> Result<(), S::Error> {
        self.core.invalidate();
        self.refresh_progress(host).await
    }

    pub async fn refresh_progress(
        &self,
        host: &impl Host<T, Error = S::Error>,
    ) -> Result<(), S::Error> {
        if self.core.schedule.borrow().disposed() || !self.activities.borrow().active.is_empty() {
            return Ok(());
        }
        let ticket = self.activities.borrow_mut().refresh();
        let result = match self.store() {
            Some(store) => host.counts(&store).await,
            None => Ok(store::Progress::default()),
        };
        if self.activities.borrow().can_publish(ticket) {
            host.publish(Snapshot::Vault(result?))?;
        }
        Ok(())
    }

    pub fn report_progress(
        &self,
        host: &impl Host<T, Error = S::Error>,
        id: u64,
        progress: Progress,
    ) -> Result<(), S::Error> {
        if self.core.schedule.borrow().disposed() {
            return Ok(());
        }
        let update = self.activities.borrow_mut().report(id, progress);
        if let Some(update) = update {
            host.publish(update)?;
        }
        Ok(())
    }

    pub async fn activity<V>(
        &self,
        host: &impl Host<T, Error = S::Error>,
        kind: Kind,
        work: impl AsyncFnOnce(u64) -> Result<V, S::Error>,
    ) -> Result<V, S::Error> {
        let active = Active {
            activities: &self.activities,
            id: self.activities.borrow_mut().begin(kind),
        };
        let result = work(active.id).await;
        let next = active.finish();
        let handoff = match next {
            Some(update) => host.publish(update),
            None => Ok(()),
        };
        // A retired operation may finish after the replacement store has
        // already requested its counts. Leave that newer read in charge.
        let needs_counts = self.activities.borrow().needs_counts;
        let refreshed = if needs_counts {
            self.refresh_progress(host).await
        } else {
            Ok(())
        };
        // Finish reporting even on failure. Preserve the original error for retries.
        let value = result?;
        handoff?;
        refreshed?;
        Ok(value)
    }
}

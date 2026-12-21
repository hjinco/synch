//! Drive the production V3 queue against a benchmark host without opening a socket.
//! Keep the scheduling and batch collectors inside the runtime.
use super::*;
use crate::{
    application::pull::PullStore,
    local::events::EventGate,
    pull::SelectionCache,
    reconcile,
    scheduler::{Action, Completed, Event, Schedule, Settled, Work as Pending},
};
use std::{cell::RefCell, rc::Rc};

#[derive(Default)]
pub struct Session {
    pub coordinator: Coordinator,
    pub events: EventGate,
    schedule: RefCell<Schedule>,
    selection: Rc<SelectionCache<(u64, u32)>>,
}

impl Session {
    pub async fn scan<S: reconcile::Scan>(
        &self,
        open: impl AsyncFn() -> Result<S, S::Error>,
        changed: impl Fn(&S::Error) -> bool,
        rules: &impl reconcile::ScanRules<S::Error>,
        options: reconcile::Options,
    ) -> Result<reconcile::Summary, S::Error> {
        reconcile::run(&self.coordinator, rules, options, open, || Ok(()), changed).await
    }

    pub fn saved(&self, path: &str) {
        self.schedule.borrow_mut().saved(path);
    }

    pub async fn drain<H: Host>(
        &self,
        host: H,
        store: &impl PullStore<Error = H::Error>,
        vault: Id,
        upload: bool,
        scan: impl AsyncFn() -> Result<(), H::Error>,
    ) -> Result<(), H::Error> {
        let generation = {
            let mut schedule = self.schedule.borrow_mut();
            schedule.start().map_err(H::invalid)?;
            schedule.dispatch(Event::Connected);
            schedule.queue(if upload { Pending::Push } else { Pending::Pull });
            schedule.status().generation
        };
        loop {
            let mut action = self.schedule.borrow_mut().begin_batch(generation);
            while let Some(next) = action {
                let queue = queue::Queue {
                    read_only: false,
                    schedule: Some(&self.schedule),
                    events: &self.events,
                    blocks: Blocks {
                        batches: Some(Default::default()),
                        grant: None,
                        note_queued: None,
                        generation: host.stages().and_then(StageQueue::generation),
                        pipeline: None,
                        host: host.clone(),
                        vault,
                        version: crate::VAULT_KEY_VERSION,
                        tables: store.tables(),
                        rejections: store,
                        coordinator: &self.coordinator,
                    },
                    store,
                    selection: self.selection.begin(Some((generation, 0))),
                    check: &|| Ok(()),
                    report: &|_| Ok(()),
                };
                let completed = match next {
                    Action::Pull => {
                        queue.pull_with_scan(None, &scan).await?;
                        Completed::Pull
                    }
                    Action::Push { priority_entry_ids } => {
                        let result = queue
                            .push_with_scan(
                                priority_entry_ids,
                                || self.schedule.borrow().should_yield_push(generation),
                                &scan,
                            )
                            .await?;
                        Completed::Push {
                            has_more: result.has_more,
                            should_pull_after_push: result.should_pull_after_push,
                            stop_reason: result.stop_reason,
                        }
                    }
                    Action::Stop { .. } => return Err(H::invalid("Transfer stopped")),
                };
                action = self
                    .schedule
                    .borrow_mut()
                    .advance_batch(generation, completed);
            }
            if self
                .schedule
                .borrow_mut()
                .settle(generation, false, false, false)
                != Settled::Continue
            {
                return Ok(());
            }
        }
    }
}

use super::{Attachment, LocalHost};
use crate::local::events::{
    self, Change, Outcome,
    dispatch::{Kind, Observed, Skipped, Source, resolve},
};
use crate::{
    SessionStore,
    execution::{coordinator, projection::Cast},
};
use sync_trace::evidence::{Local, Subject};

#[allow(async_fn_in_trait)]
pub trait EventHost: LocalHost {
    type File;
    async fn observe(
        &self,
        attachment: &super::Attachment<Self::FileStore>,
        path: String,
        change: Change,
        file: Option<Self::File>,
        check: &dyn Fn() -> Result<(), Self::Error>,
    ) -> Result<Outcome, Self::Error>;
    fn notify(&self) -> Result<(), Self::Error>;
    /// Count time spent recording a note toward the existing debounce.
    fn notify_note_edit(&self, _elapsed_ms: f64) -> Result<(), Self::Error> {
        self.notify()
    }
}

impl<T: SessionStore> Attachment<T> {
    pub async fn observe<
        I: events::Observer<Error = T::Error>,
        O: coordinator::Store<Error = T::Error>,
    >(
        &self,
        gate: &events::EventGate,
        path: String,
        change: events::Change,
        check: &dyn Fn() -> Result<(), T::Error>,
        open: impl FnOnce(T) -> Result<(O, I, bool), T::Error>,
    ) -> Result<events::Outcome, T::Error> {
        let (owners, io, local_only) = open(self.store.clone())?;
        events::observe(
            self.state.clone(),
            owners,
            io,
            path,
            change,
            events::Observation {
                local_only,
                gate,
                check,
            },
        )
        .await
    }
}

/// Reserve synchronously. A rename must claim the old path before recovery.
pub fn submit<H: EventHost>(
    host: H,
    event: impl Source<Error = H::Error, File = H::File>,
) -> Result<impl Future<Output = Result<&'static str, H::Error>>, H::Error> {
    let work = submit_detailed(host, event)?;
    Ok(async move {
        // Preserve the native and Wasm watcher contract.
        Ok(match work.await? {
            Some(outcome) if outcome.decision.schedules_work() => "queued",
            Some(outcome) if outcome.operation == "delete" => "untracked-delete",
            _ => "ignored",
        })
    })
}

/// None means the source expired or inspection found no event.
pub fn submit_detailed<H: EventHost>(
    host: H,
    event: impl Source<Error = H::Error, File = H::File>,
) -> Result<impl Future<Output = Result<Option<Outcome>, H::Error>>, H::Error> {
    host.session_state().check_open().map_err(H::invalid)?;
    let version = host.session_state().file_version();
    let kind = event.kind()?;
    let trace = host.session_state().scheduler.observer().scope();
    let cause = trace
        .enabled()
        .then(|| trace.local(Subject::default(), Local::Received(kind)))
        .flatten();
    let trace = trace.because(cause);
    version.check_host(&host, "local work")?;
    Ok(host.local_attached(
        matches!(kind, Kind::Rename),
        async move |host, attachment| {
            let check = || version.check_host(host, "local work");
            let Observed { path, change, file } = match resolve(&event, kind, &check).await {
                Ok(Ok(event)) => event,
                Ok(Err(skipped)) => {
                    let (path, event) = match skipped {
                        Skipped::Expired(path) => (path, Local::Expired),
                        Skipped::Ignored(path) => (path, Local::InspectionIgnored),
                    };
                    trace.local(
                        Subject {
                            path: path.as_deref(),
                            ..Default::default()
                        },
                        event,
                    );
                    return Ok(None);
                }
                Err(e) => {
                    trace.local(Subject::default(), Local::Failed);
                    return Err(e);
                }
            };
            let attachment =
                attachment.ok_or_else(|| H::invalid("Sync store is not initialized."))?;
            let bound;
            let attachment = if trace.enabled() {
                if let Change::Rename {
                    old_path,
                    from_included,
                    ..
                } = &change
                {
                    trace.local(
                        Subject::path(old_path),
                        Local::RenameFrom {
                            included: *from_included,
                        },
                    );
                }
                trace.local(
                    Subject::path(&path),
                    Local::Resolved(match change {
                        Change::Create => Kind::Create,
                        Change::Modify => Kind::Modify,
                        Change::Delete => Kind::Delete,
                        Change::Rename { .. } => Kind::Rename,
                    }),
                );
                bound = attachment.with_trace(trace.clone());
                &bound
            } else {
                attachment
            };
            let outcome = host
                .observe(attachment, path, change, file, &check)
                .await
                .inspect_err(|_| {
                    trace.local(Subject::default(), Local::Failed);
                })?;
            check()?;
            let schedules = outcome.decision.schedules_work();
            if trace.enabled() {
                trace.local(
                    Subject::path(&outcome.path),
                    Local::Result {
                        decision: outcome.decision.cast(),
                        schedules,
                    },
                );
            }
            if schedules {
                notify(host, &outcome, &event)?;
                trace.local(Subject::path(&outcome.path), Local::Wake);
            }
            Ok(Some(outcome))
        },
    ))
}

fn notify<H: EventHost>(host: &H, change: &Outcome, event: &impl Source) -> Result<(), H::Error> {
    if matches!(change.operation, "create" | "modify") && sync_rules::is_markdown(&change.path) {
        host.session_state()
            .scheduler
            .schedule
            .borrow_mut()
            .saved(&change.path);
        if change.operation == "modify" && change.decision == events::Decision::Queued {
            return host.notify_note_edit(event.elapsed_ms());
        }
    }
    host.notify()
}

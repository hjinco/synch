use super::{Attachment, LocalHost};
use crate::local::events::{
    self, Change, Outcome,
    dispatch::{Kind, Observed, Source, resolve},
};
use crate::{SessionStore, execution::coordinator};
#[derive(serde::Serialize)]
pub struct QueuedEvent<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    source: &'static str,
    #[serde(flatten)]
    change: &'a Outcome,
}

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
    fn record(&self, event: &QueuedEvent<'_>) -> Result<(), Self::Error>;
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
    version.check_host(&host, "local work")?;
    Ok(host.local_attached(
        matches!(kind, Kind::Rename),
        async move |host, attachment| {
            let check = || version.check_host(host, "local work");
            let Some(Observed { path, change, file }) = resolve(&event, kind, &check).await? else {
                return Ok(None);
            };
            let attachment =
                attachment.ok_or_else(|| H::invalid("Sync store is not initialized."))?;
            let outcome = host.observe(attachment, path, change, file, &check).await?;
            check()?;
            if outcome.decision.schedules_work() {
                host.record(&QueuedEvent {
                    kind: "local_file_queued",
                    source: "event",
                    change: &outcome,
                })?;
                check()?;
                notify(host, &outcome, &event)?;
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

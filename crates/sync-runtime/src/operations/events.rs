use super::{Attachment, LocalHost};
use crate::local::events::{
    self, Change, Outcome,
    dispatch::{Kind, Observed, Source, resolve},
};
use crate::{SessionStore, coordinator};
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
    host.operations().check_open().map_err(H::invalid)?;
    let version = host.operations().file_version();
    let kind = event.kind()?;
    version.check_host(&host, "local work")?;
    Ok(host.local_attached(
        matches!(kind, Kind::Rename),
        async move |host, attachment| {
            let check = || version.check_host(host, "local work");
            let Some(Observed { path, change, file }) = resolve(&event, kind, &check).await? else {
                return Ok("ignored");
            };
            let attachment =
                attachment.ok_or_else(|| H::invalid("Sync store is not initialized."))?;
            let outcome = host.observe(attachment, path, change, file, &check).await?;
            check()?;
            match outcome {
                Outcome::Skipped(reason) => Ok(reason),
                queued @ Outcome::Queued { .. } => {
                    host.record(&QueuedEvent {
                        kind: "local_file_queued",
                        source: "event",
                        change: &queued,
                    })?;
                    check()?;
                    if let Outcome::Queued {
                        operation: "create" | "modify",
                        path,
                        ..
                    } = &queued
                        && crate::rules::is_markdown(path)
                    {
                        host.operations()
                            .scheduler
                            .schedule
                            .borrow_mut()
                            .saved(path);
                    }
                    host.notify()?;
                    Ok("queued")
                }
            }
        },
    ))
}

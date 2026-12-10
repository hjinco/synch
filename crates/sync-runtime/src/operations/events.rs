use super::LocalHost;
use crate::local::events::{
    Change, Outcome,
    dispatch::{Kind, Observed, Source, resolve},
};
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
        path: String,
        change: Change,
        file: Option<Self::File>,
        check: &dyn Fn() -> Result<(), Self::Error>,
    ) -> Result<Outcome, Self::Error>;
    fn record(&self, event: &QueuedEvent<'_>) -> Result<(), Self::Error>;
    fn notify(&self) -> Result<(), Self::Error>;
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
    Ok(host.local(matches!(kind, Kind::Rename), async move |host| {
        let check = || version.check_host(host, "local work");
        let Some(Observed { path, change, file }) = resolve(&event, kind, &check).await? else {
            return Ok("ignored");
        };
        let outcome = host.observe(path, change, file, &check).await?;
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
                host.notify()?;
                Ok("queued")
            }
        }
    }))
}

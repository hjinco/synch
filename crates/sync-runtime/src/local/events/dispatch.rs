use super::{Change, Outcome};
use crate::operations::LocalHost;

#[derive(Clone, Copy)]
pub enum Kind {
    Create,
    Modify,
    Delete,
    Rename,
    Watch,
}

pub struct Rename<F> {
    pub old_path: String,
    pub from_included: bool,
    pub file: Option<F>,
}

#[derive(Clone, Copy)]
pub enum Inspection<F> {
    Ignore,
    Missing,
    File(F),
}

/// Only the kind is read at admission. File access and watcher inspection
/// must wait for earlier edits, and stale callbacks must not read the file.
#[allow(async_fn_in_trait)]
pub trait Source {
    type Error;
    type File;
    fn kind(&self) -> Result<Kind, Self::Error>;
    fn current(&self) -> Result<bool, Self::Error>;
    fn path(&self) -> Result<String, Self::Error>;
    fn file(&self) -> Self::File;
    fn rename(&self) -> Result<Rename<Self::File>, Self::Error>;
    async fn inspect(&self) -> Result<Inspection<Self::File>, Self::Error>;
}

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
        if !event.current()? {
            return Ok("ignored");
        }
        check()?;
        // Bind the path before an asynchronous inspection, but ignore malformed
        // paths for watcher events that do not describe a change.
        let path = event.path();
        let (change, file) = match kind {
            Kind::Create => (Change::Create, Some(event.file())),
            Kind::Modify => (Change::Modify, Some(event.file())),
            Kind::Delete => (Change::Delete, None),
            Kind::Rename => {
                let Rename {
                    old_path,
                    from_included,
                    file,
                } = event.rename()?;
                (
                    Change::Rename {
                        old_path,
                        from_included,
                        has_file: file.is_some(),
                    },
                    file,
                )
            }
            Kind::Watch => {
                let change = match event.inspect().await? {
                    Inspection::Ignore => return Ok("ignored"),
                    Inspection::Missing => (Change::Delete, None),
                    Inspection::File(file) => (Change::Modify, Some(file)),
                };
                check()?;
                if !event.current()? {
                    return Ok("ignored");
                }
                change
            }
        };
        let path = path?;
        check()?;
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

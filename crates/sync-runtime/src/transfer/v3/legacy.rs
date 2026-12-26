//! Whole v2 envelopes retained as current or historical v3 roots.
use super::*;
#[derive(Clone, Copy)]
pub enum WholeUse {
    History,
    Install { replacing: bool },
}

/// One payload grant spans the GET and all local verification. Native
/// readers can borrow CPU and disk for a window while the HTTP stream
/// stays open. Buffered readers release HTTP before requesting CPU.
#[allow(async_fn_in_trait)]
pub trait WholeWork<H: Host> {
    fn reservation(&self) -> Result<&Grant<H>, H::Error>;
    async fn run_stage<R>(
        &self,
        stage: ResourceStage,
        task: impl Future<Output = Result<R, H::Error>>,
    ) -> Result<R, H::Error>;
    async fn during_stream<R>(
        &self,
        stage: ResourceStage,
        task: impl Future<Output = Result<R, H::Error>>,
    ) -> Result<R, H::Error>;
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> WholeWork<H> for Blocks<'_, H, T> {
    fn reservation(&self) -> Result<&Grant<H>, H::Error> {
        self.grant()
    }
    async fn run_stage<R>(
        &self,
        stage: ResourceStage,
        task: impl Future<Output = Result<R, H::Error>>,
    ) -> Result<R, H::Error> {
        self.stage(stage, task).await
    }
    async fn during_stream<R>(
        &self,
        stage: ResourceStage,
        task: impl Future<Output = Result<R, H::Error>>,
    ) -> Result<R, H::Error> {
        self.control(stage, task).await
    }
}

/// No bytes can be visited until the entire envelope has authenticated.
#[allow(async_fn_in_trait)]
pub trait WholeStage<H: Host>: manifest::Stage<H> {
    async fn visit(
        self,
        consume: impl FnMut(&[u8]) -> Result<(), H::Error>,
    ) -> Result<(), H::Error>;
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn authenticate_whole(
        &self,
        mut opened: metadata::Opened,
        stored: u64,
        updated_at: f64,
    ) -> Result<Option<Target>, H::Error> {
        let revision = opened.revision;
        let entry_id = revision.entry_id.to_string();
        let key = opened.meta.content_key_version;
        // A v2 metadata record may omit the digest. Recover it only from
        // a previously verified revision of this same immutable object.
        if opened.meta.sha256.is_none() && key == Some(self.version) {
            let prior = store::by_id(self.tables, &entry_id)
                .await
                .map_err(Into::into)?;
            opened.meta.sha256 = prior
                .and_then(|record| record.state().remote)
                .filter(|row| {
                    row.v3.as_ref().is_some_and(|info| {
                        info.content_ref == revision.content_ref
                            && info.content_key_version == Some(self.version)
                    })
                })
                .and_then(|row| row.hash)
                .as_deref()
                .map(crate::execution::mutation::parse_digest)
                .transpose()
                .map_err(H::invalid)?;
        }
        let object = opened.whole(stored).map_err(H::invalid)?;
        let path = opened.meta.path;
        if key != Some(self.version) {
            return Ok(None);
        }
        let row = RemoteRow {
            entry_id,
            path: Some(path.clone()),
            revision: revision.revision,
            v3: Some(Box::new(RevisionInfo {
                metadata_key_version: self.version,
                content_key_version: Some(self.version),
                length: Some(object.length()),
                content_ref: revision.content_ref,
            })),
            blob_id: None,
            hash: opened.meta.sha256.as_ref().map(digest),
            deleted: false,
            updated_at,
        };
        Ok(Some(Target {
            revision,
            path,
            row,
            payload: Payload::Whole(object),
        }))
    }

    pub(super) async fn fetch_whole(
        &self,
        object: http::Whole,
        path: &str,
        usage: WholeUse,
    ) -> Result<(impl WholeStage<H>, FileDigest), H::Error> {
        if !self.host.can_read_whole(object) {
            return Err(H::invalid("Legacy download unavailable"));
        }
        let host = self.host.clone();
        let name = path.to_owned();
        let generation = self.generation;
        let (stage, file) = self
            .host
            .read_whole(object, path, usage, self, move || {
                host.budget().check()?;
                if let Some(queue) = host.stages() {
                    queue.check(generation.ok_or_else(|| H::invalid("Closed block session"))?)?;
                }
                host.session(&name, Direction::Download)
            })
            .await?;
        if !object.verifies(file) {
            return Err(H::invalid("Invalid legacy download"));
        }
        Ok((stage, file))
    }
}

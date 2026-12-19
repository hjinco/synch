//! Whole v2 envelopes retained as current or historical v3 roots.
use super::*;
use serde::Deserialize;
use sync_content::v3::EncryptedRevision;

/// Projection of a list_entry_versions item. Only the source revision
/// authorizes this read. Never substitute the entry's current revision.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetainedVersion {
    pub source_revision: u64,
    pub op: Operation,
    pub content_ref: ContentRef<Id>,
    pub root_cipher_bytes: u64,
    pub encrypted_metadata: String,
    pub captured_at: f64,
}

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
    /// Old senders sometimes included a blob ID in the authenticated
    /// context of a delete. It never grants access to content.
    pub(super) async fn legacy_deletion(
        &self,
        entry_id: &str,
        revision: u64,
        blob_id: Option<&str>,
        wire: &str,
    ) -> Result<Option<String>, H::Error> {
        #[derive(Deserialize)]
        struct Envelope {
            version: f64,
        }
        // Select only legacy metadata v1. Leave unknown formats pending.
        if !serde_json::from_str::<Envelope>(wire).is_ok_and(|env| env.version == 1.) {
            return Ok(None);
        }
        if let Some(id) = blob_id {
            id.parse::<Id>().map_err(H::invalid)?;
        }
        let context = crate::mutation::Context {
            entry_id,
            revision,
            op: Operation::Delete,
            blob_id,
        };
        let meta = self
            .crypto(self.host.cipher().decrypt_metadata(wire, &context))
            .await?;
        if meta.hash.is_some() || meta.path.contains('\0') {
            return Err(H::invalid("Invalid legacy deletion metadata"));
        }
        Ok(Some(meta.path))
    }

    pub(super) async fn authenticate_whole(
        &self,
        remote: &Remote,
        root: Id,
    ) -> Result<Target, H::Error> {
        if remote.deleted || !crate::is_safe_size(remote.updated_at) {
            return Err(H::invalid("Invalid whole-file revision"));
        }
        let revision = Revision {
            entry_id: remote.entry_id,
            revision: remote.revision,
            op: Operation::Upsert,
            content_ref: Some(remote.content_ref),
        };
        let entry_id = remote.entry_id.to_string();
        let blob = root.to_string();
        let (path, length, expected) =
            if let Ok(envelope) = EncryptedRevision::parse(&remote.encrypted_metadata) {
                let meta = self
                    .crypto(
                        self.host
                            .cipher()
                            .v3(self.vault, self.version)
                            .open_revision(revision, &envelope),
                    )
                    .await?;
                if meta.content_key_version != Some(self.version) {
                    return Err(H::invalid("Unexpected legacy content key"));
                }
                (meta.path, meta.length, meta.sha256)
            } else {
                let context = crate::mutation::Context {
                    entry_id: &entry_id,
                    revision: remote.revision,
                    op: Operation::Upsert,
                    blob_id: Some(&blob),
                };
                let meta = self
                    .crypto(
                        self.host
                            .cipher()
                            .decrypt_metadata(&remote.encrypted_metadata, &context),
                    )
                    .await?;
                (
                    meta.path,
                    None,
                    meta.hash
                        .as_deref()
                        .map(crate::mutation::parse_digest)
                        .transpose()
                        .map_err(H::invalid)?,
                )
            };
        // A v2 metadata record may omit the digest. Recover it only from
        // a previously verified revision of this same immutable object.
        let expected = if expected.is_none() {
            let prior = store::by_id(self.tables, &entry_id)
                .await
                .map_err(Into::into)?;
            prior
                .and_then(|record| record.state().remote)
                .filter(|row| {
                    row.v3.as_ref().is_some_and(|info| {
                        info.content_ref == revision.content_ref
                            && info.content_key_version == Some(self.version)
                    })
                })
                .and_then(|row| row.hash)
                .as_deref()
                .map(crate::mutation::parse_digest)
                .transpose()
                .map_err(H::invalid)?
        } else {
            expected
        };
        let object = http::Whole::new(
            remote.entry_id,
            remote.revision,
            root,
            remote.root_cipher_bytes,
            expected,
        )
        .map_err(H::invalid)?;
        if length.is_some_and(|n| n != object.length()) {
            return Err(H::invalid("Conflicting legacy length"));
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
            hash: expected.as_ref().map(digest),
            deleted: false,
            updated_at: remote.updated_at,
        };
        Ok(Target {
            revision,
            path,
            row,
            payload: Payload::Whole(object),
        })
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
                host.session(&name, false)
            })
            .await?;
        if !object.verifies(file) {
            return Err(H::invalid("Invalid legacy download"));
        }
        Ok((stage, file))
    }

    /// A retained read has no installation, journal or cursor side effects.
    /// The caller accounts for any copies retained beyond each callback.
    pub async fn read_retained_whole(
        &self,
        entry: Id,
        version: RetainedVersion,
        mut consume: impl FnMut(&[u8]) -> Result<(), H::Error>,
    ) -> Result<FileDigest, H::Error> {
        self.guarded(async {
            let ContentRef::WholeV2(root) = version.content_ref else {
                return Err(H::invalid("Expected a retained whole root"));
            };
            let target = self
                .authenticate_whole(
                    &Remote {
                        entry_id: entry,
                        revision: version.source_revision,
                        deleted: version.op != Operation::Upsert,
                        updated_at: version.captured_at,
                        encrypted_metadata: version.encrypted_metadata,
                        content_ref: version.content_ref,
                        root_cipher_bytes: version.root_cipher_bytes,
                    },
                    root,
                )
                .await?;
            let Payload::Whole(object) = target.payload else {
                return Err(H::invalid("Missing legacy object"));
            };
            let path = &target.path;
            self.admit(path, false).await?;
            if !self.host.can_read_whole(object) {
                return Err(H::invalid("Legacy download unavailable"));
            }
            let cost = self
                .download_cost(&target, None, Purpose::Other)
                .ok_or_else(|| H::invalid("Legacy read exceeds budget"))?;
            let attempt = self
                .reserved(
                    path,
                    cost.bytes,
                    cost.purpose,
                    stages::OperationKind::Download {
                        manifest: false,
                        snapshot: cost.snapshot,
                    },
                )
                .await?;
            if cost.snapshot
                != matches!(
                    attempt.host.reader(),
                    Some(manifest::Reader::Snapshot { .. })
                )
            {
                return Err(H::invalid("Legacy reader changed"));
            }
            let (stage, file) = attempt.fetch_whole(object, path, WholeUse::History).await?;
            attempt.admit(path, false).await?;
            attempt
                .stage(
                    ResourceStage::Disk,
                    stage.visit(|part| {
                        attempt.check(path, false)?;
                        consume(part)
                    }),
                )
                .await?;
            Ok(file)
        })
        .await
    }
}

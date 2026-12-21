//! One content operation at a time. The caller selects an entry and a
//! vault key. Neither an upload receipt nor an installation advances a cursor.
mod acknowledge;
mod attempt;
mod batch;
#[cfg(feature = "test-support")]
pub mod benchmark;
mod dispatch;
mod download;
mod legacy;
pub use legacy::{RetainedVersion, WholeStage, WholeUse, WholeWork};
mod pricing;
mod rescan;
use rescan::{Installation, Rescan};
mod receipt;
mod restore;
mod retained;
mod revision;
mod stages;
pub use pricing::{snapshot_fits, upload_purpose};
mod queue;
pub use queue::Page;
pub(super) mod session;
pub use session::{Session, Task};
pub mod manifest;
mod upload;
pub use crate::transport::v3::Remote;
use crate::{
    Operation, SessionStore,
    coordinator::{Coordinator, Resources},
    memory::{
        ByteBudget, Charged, ContentReservation, Hold, Priority, Purpose, Stage as ResourceStage,
        StageQueue, Work,
    },
    operations::Attachment,
    push::commit::{BatchReply, ServerRejection},
    realtime::{NegotiatedSession, SyncProtocol, V3Mutation},
    rules,
    transport::v3::{self as http, Reply},
};
use download::{Payload, Target};
use sync_content::{
    ContentRef,
    crypto::Cipher,
    v3::{Block, FileDigest, Id, KeyVersion, Metadata, Revision},
};
use sync_platform::{Bytes, Crypto};
use sync_vault_io::{Expected, Writer};
use sync_vault_store::{
    self as store, BaseRow, Lookup, Op, PushWrite, RemoteRow, RevisionInfo, Row, StateInput,
    StateRow, Tables,
};

const SLOT: u64 = 36 * 1024 * 1024;

pub type Cache<B, E> = std::rc::Rc<crate::memory::RetryCache<B, E>>;

type WriterText<H> = <<H as Host>::Writer as Writer>::Text;

/// An atomic writer can compare raw bytes or a strictly decoded original.
/// Keep the prepared text across the journal write to avoid a second decode.
pub enum Comparison<T> {
    Bytes,
    Text(T),
}
impl<T> Comparison<T> {
    fn expected<'a, B>(&'a self, bytes: &'a B) -> Expected<'a, B, T> {
        match self {
            Self::Bytes => Expected::Bytes(bytes),
            Self::Text(text) => Expected::Text(text),
        }
    }
}

pub use crate::scheduler::status::InstallDeferral;

#[allow(async_fn_in_trait)]
pub trait Host: Clone + 'static {
    type Error: Clone;
    type Bytes: Bytes + Clone + manifest::DownloadBuffer;
    type Crypto: Crypto<Bytes = Self::Bytes, Error = Self::Error>;
    type Http: http::Host<Bytes = Self::Bytes, Error = Self::Error>;
    type Writer: Writer<Bytes = Self::Bytes, Error = Self::Error>;

    fn invalid(message: &str) -> Self::Error;
    async fn list(&self, request: &crate::pull::Request) -> Result<Page, Self::Error>;
    async fn versions(
        &self,
        _request: &serde_json::Value,
    ) -> Result<Option<crate::history::Page>, Self::Error> {
        Ok(None)
    }
    fn server_code(error: &Self::Error) -> Option<String>;
    fn http_congested(_error: &Self::Error) -> bool {
        false
    }
    fn transfer_missing(error: &Self::Error) -> bool;
    fn transfer_closed(error: &Self::Error) -> bool;
    fn cache(&self) -> Result<Cache<Self::Bytes, Self::Error>, Self::Error>;
    fn rejected(&self, error: ServerRejection) -> Self::Error;
    /// An individual HTTP error has no transport status and must not be
    /// treated as a realtime session instruction.
    fn batch_error(code: String) -> Self::Error;
    fn uuid(&self) -> Result<Id, Self::Error>;
    fn now(&self) -> f64;
    /// Observe completed transfers only after the local entry commits.
    fn file_completed(&self, _upload: bool, _path: &str, _op: Operation, _revision: u64) {}
    fn http(&self) -> &Self::Http;
    fn writer(&self) -> &Self::Writer;
    fn budget(&self) -> &ByteBudget<Self::Bytes, Self::Error>;
    fn stages(&self) -> Option<&StageQueue<Self::Bytes, Self::Error>>;
    /// Finish best-effort release of an acquired server read lease when
    /// a cancelled drain can no longer poll its own cleanup.
    fn cleanup(&self, task: impl Future<Output = ()> + 'static);
    /// Scope worker callbacks to this attempt only.
    fn for_grant(&self, _grant: &Grant<Self>) -> Self {
        self.clone()
    }
    /// Cap repeated live reads at the size priced before taking the path lock.
    fn limit_verification(&mut self, _bytes: u64) {}
    /// Legacy installed rows can lack a size. Stat them before admission.
    async fn verification_size(&self, _path: &str) -> Result<Option<u64>, Self::Error> {
        Ok(None)
    }
    /// A snapshot reader can reject growth before fetching a replacement.
    async fn fits_verification(&self, _path: &str) -> Result<bool, Self::Error> {
        Ok(true)
    }
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    fn session(&self, path: &str, upload: bool) -> Result<NegotiatedSession, Self::Error>;
    /// Byte-preserving comparison is required for conditional text updates.
    fn comparison(
        &self,
        _path: &str,
        _current: &Self::Bytes,
    ) -> Result<Option<Comparison<WriterText<Self>>>, Self::Error> {
        Ok(Some(Comparison::Bytes))
    }
    fn decode_replacement(bytes: &Self::Bytes) -> Result<WriterText<Self>, Self::Error> {
        Self::Writer::decode(bytes).ok_or_else(|| Self::invalid("Binary replacement unavailable"))
    }
    /// Read the device setting only for an unresolved, verified conflict.
    fn conflict_policy(&self) -> Result<crate::conflict::Policy, Self::Error> {
        Ok(crate::conflict::Policy::ConflictCopy)
    }
    fn config_path(&self, _path: &str) -> Result<rules::ConfigPath, Self::Error> {
        Ok(rules::ConfigPath::Ordinary)
    }
    async fn exclusion(&self, path: &str) -> Result<rules::Exclusion, Self::Error>;
    /// No reader or publication guarantees are inferred from the platform.
    fn reader(&self) -> Option<manifest::Reader> {
        None
    }
    fn writes(&self, _path: &str) -> manifest::Writes {
        manifest::Writes::default()
    }
    /// Verify a buffered destination within the admitted limit. Snapshot adapters
    /// check size before the read and reject growth after allocation.
    async fn source(&self, path: &str) -> Result<Self::Bytes, Self::Error>;
    /// A stat-checked whole-file read may discover growth after allocation.
    /// Hosts with a hard read limit can use their block reader here.
    async fn snapshot(
        &self,
        path: &str,
        limit: u64,
        _hold: crate::memory::Hold,
    ) -> Result<Self::Bytes, Self::Error> {
        let bytes = self.source(path).await?;
        if bytes.len() as u64 > limit {
            return Err(Self::invalid("Snapshot exceeds read limit"));
        }
        Ok(bytes)
    }
    fn journal_full(_error: &Self::Error) -> bool {
        false
    }
    fn deferred_snapshot(&self, _error: &Self::Error) -> bool {
        false
    }
    /// Give the host a chance to process cancellation during buffered planning.
    async fn yield_upload(&self) -> Result<(), Self::Error> {
        self.budget().check()
    }
    /// Let already runnable host completions join a newly opened batch.
    async fn batch_turn(&self) -> Result<(), Self::Error> {
        self.budget().check()
    }
    /// Revalidate the named file within the caller's existing reservation.
    async fn upload_digest(&self, path: &str, _limit: u64) -> Result<(String, u64), Self::Error> {
        self.local_digest(path).await
    }
    async fn local_hash(&self, path: &str) -> Result<String, Self::Error> {
        Ok(self.local_digest(path).await?.0)
    }
    async fn local_digest(&self, path: &str) -> Result<(String, u64), Self::Error> {
        let file = FileDigest::from_buffer(&self.source(path).await?);
        Ok((digest(&file.sha256), file.length))
    }
    /// The default uses the same vault writer as v2. Native hosts may
    /// provide stronger guarantees such as exclusive moves and local trash.
    async fn move_checked(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        _revision: Revision,
    ) -> Result<bool, Self::Error> {
        let writer = self.writer();
        let matches = async |path: &str| {
            Ok::<_, Self::Error>(writer.exists(path).await? && self.local_hash(path).await? == hash)
        };
        let check = |path: &str| {
            self.budget().check()?;
            Ok::<_, Self::Error>(self.session(path, false)?.protocol == SyncProtocol::V3)
        };
        if writer.exists(from).await? {
            let applied = if let Some(to) = to {
                sync_vault_io::rename_if(writer, from, to, async || {
                    Ok(matches(from).await?
                        && !writer.exists(to).await?
                        && check(from)?
                        && check(to)?
                        && self.writes(from).rename
                        && self.writes(to).rename)
                })
                .await?
            } else {
                sync_vault_io::remove_if(writer, from, async || {
                    Ok(matches(from).await? && check(from)? && self.writes(from).remove)
                })
                .await?
            };
            if !applied {
                return Ok(false);
            }
        }
        // A prior attempt may have changed the disk before its state write.
        if let Some(to) = to
            && !matches(to).await?
        {
            return Ok(false);
        }
        Ok(!writer.exists(from).await?)
    }
    /// An interrupted replacement may have captured a local rename before
    /// installing any bytes. Equal paths request recovery into a vacant
    /// source. Hosts without a verified capture must decline the operation.
    async fn restore_capture(
        &self,
        path: &str,
        hash: &str,
        revision: Revision,
    ) -> Result<bool, Self::Error> {
        self.move_checked(path, Some(path), hash, revision).await
    }
    /// Only a failure before publication can defer an individual download.
    fn staging_deferral(_error: &Self::Error) -> Option<InstallDeferral> {
        None
    }
    fn installation_deferred(&self, _reason: InstallDeferral) -> Result<(), Self::Error> {
        Ok(())
    }
    fn defer_install_error(&self, error: &Self::Error) -> Result<bool, Self::Error> {
        if let Some(reason) = Self::staging_deferral(error) {
            self.installation_deferred(reason)?;
            return Ok(true);
        }
        Ok(self.deferred_snapshot(error))
    }
    fn buffer_unavailable() -> Self::Error {
        Self::invalid("Download buffer unavailable")
    }
    fn can_read_whole(&self, object: http::Whole) -> bool {
        object.fits_buffer()
            && match self.reader() {
                Some(reader @ manifest::Reader::Snapshot { .. }) => {
                    reader.verifies(object.length())
                }
                _ => object.length() <= sync_content::v3::MAX_BLOCK as u64,
            }
    }
    async fn read_whole(
        &self,
        object: http::Whole,
        _path: &str,
        _usage: WholeUse,
        work: &impl WholeWork<Self>,
        admit: impl Fn() -> Result<NegotiatedSession, Self::Error> + 'static,
    ) -> Result<(impl WholeStage<Self>, FileDigest), Self::Error> {
        let grant = work.reservation()?;
        let hold = grant.hold(object.stored())?;
        let bytes = work
            .run_stage(
                ResourceStage::Http,
                object.buffered(self.http(), hold.clone(), admit),
            )
            .await?;
        // The pipeline permit must remain the innermost hold so a late
        // WebCrypto completion retains CPU and the payload reservation.
        hold.scope(work.run_stage(ResourceStage::Cpu, async {
            let plain = grant.hold(object.length())?;
            let data = self
                .cipher()
                .decrypt_blob(&bytes, &object.root().to_string())
                .await
                .map_err(|e| e.into_host(Self::invalid))?;
            let file = FileDigest::from_buffer(&data);
            Ok((manifest::BufferedDownload::complete(data, plain), file))
        }))
        .await
    }
    async fn begin_download(
        &self,
        grant: &crate::memory::ContentReservation<Self::Bytes, Self::Error>,
        path: &str,
        file: FileDigest,
        replacing: bool,
    ) -> Result<impl manifest::Stage<Self>, Self::Error>;
    async fn finish_download(&self, _operation: Id) -> Result<(), Self::Error> {
        Ok(())
    }
    async fn upload_source(
        &self,
        grant: &crate::memory::ContentReservation<Self::Bytes, Self::Error>,
        path: &str,
        expected: FileDigest,
    ) -> Result<impl manifest::Source<Error = Self::Error, Bytes = Self::Bytes>, Self::Error>;
    async fn commit_batch(&self, mutations: &[V3Mutation<'_>]) -> Result<BatchReply, Self::Error>;
    async fn commit(&self, mutation: V3Mutation<'_>) -> Result<BatchReply, Self::Error> {
        self.commit_batch(&[mutation]).await
    }
}

type Grant<H> = ContentReservation<<H as Host>::Bytes, <H as Host>::Error>;

pub struct Blocks<'a, H: Host, T> {
    batches: Option<std::rc::Rc<batch::Batches<H>>>,
    grant: Option<Grant<H>>,
    note_queued: Option<f64>,
    generation: Option<u64>,
    pipeline: Option<sync_resources::memory::Pipeline<'a, H::Bytes, H::Error>>,
    host: H,
    vault: Id,
    version: KeyVersion,
    tables: &'a T,
    rejections: &'a dyn receipt::Rejections<H::Error>,
    coordinator: &'a Coordinator,
}

impl<S: crate::application::pull::PullStore> Attachment<S> {
    fn blocks<H: Host<Error = S::Error>>(
        &self,
        host: H,
        vault: Id,
    ) -> Blocks<'_, H, impl Tables<Error: Into<S::Error>>> {
        Blocks {
            batches: None,
            grant: None,
            note_queued: None,
            generation: host.stages().and_then(StageQueue::generation),
            pipeline: None,
            host,
            vault,
            version: crate::VAULT_KEY_VERSION,
            tables: self.store.tables(),
            rejections: &self.store,
            coordinator: &self.state,
        }
    }
}

fn digest(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(64);
    for &b in bytes {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 15) as usize] as char);
    }
    hex
}

struct File {
    revision: Revision,
    file: FileDigest,
    path: String,
    version: KeyVersion,
}

impl File {
    fn direct(&self) -> Result<Block, &'static str> {
        let Some(ContentRef::Block(id)) = self.revision.content_ref else {
            return Err("Expected a direct block");
        };
        Ok(Block {
            id,
            length: self
                .file
                .length
                .try_into()
                .map_err(|_| "Invalid direct length")?,
            sha256: self.file.sha256,
        })
    }
    fn metadata(&self) -> Metadata {
        Metadata {
            path: self.path.clone(),
            content_key_version: Some(self.version),
            length: Some(self.file.length),
            sha256: Some(self.file.sha256),
        }
    }
    fn row(&self, now: f64) -> RemoteRow {
        RemoteRow {
            entry_id: self.revision.entry_id.to_string(),
            revision: self.revision.revision,
            path: Some(self.path.clone()),
            deleted: false,
            blob_id: None,
            hash: Some(digest(&self.file.sha256)),
            updated_at: now,
            v3: Some(Box::new(RevisionInfo {
                metadata_key_version: self.version,
                content_key_version: Some(self.version),
                content_ref: self.revision.content_ref,
                length: Some(self.file.length),
            })),
        }
    }
    fn resources(&self) -> Resources {
        Resources {
            entries: vec![self.revision.entry_id.to_string()],
            paths: vec![self.path.clone()],
        }
    }
}

fn installed(row: RemoteRow) -> StateInput {
    let mut local = Row::from(row.clone());
    local.revision = None;
    StateInput {
        entry_id: row.entry_id.clone(),
        base: BaseRow {
            entry_id: row.entry_id.clone(),
            revision: row.revision,
            path: row.path.clone(),
            hash: row.hash.clone(),
            v3: row.v3.clone(),
            blob_id: None,
            deleted: row.deleted,
        },
        local: (!row.deleted).then_some(local),
        remote: Some(row),
        dirty: None,
    }
}

// A preceding change may still hold a path that this entry will reuse.
// Distinguish that dependency from a missing entry and a failed store read.
struct Ownership {
    state: Option<StateRow>,
    has_other_owner: bool,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    fn grant(&self) -> Result<&Grant<H>, H::Error> {
        self.grant
            .as_ref()
            .ok_or_else(|| H::invalid("Missing block reservation"))
    }

    fn check(&self, path: &str, upload: bool) -> Result<(), H::Error> {
        if !rules::portable(path) || rules::normalize(path) != path {
            return Err(H::invalid("Invalid block path"));
        }
        self.check_session(path, upload)
    }

    fn check_session(&self, path: &str, upload: bool) -> Result<(), H::Error> {
        sync_vault_io::writable(self.host.writer(), path)?;
        self.check_generation()?;
        if self.host.session(path, upload)?.protocol != SyncProtocol::V3 {
            return Err(H::invalid("Expected v3 block session"));
        }
        Ok(())
    }

    async fn admit(&self, path: &str, upload: bool) -> Result<(), H::Error> {
        self.check(path, upload)?;
        if self.host.exclusion(path).await?.excluded() {
            return Err(H::invalid("Excluded block path"));
        }
        // The borrowed spelling cannot change during the exclusion check.
        // The session, generation and writer permissions can.
        self.check_session(path, upload)
    }

    async fn send(
        &self,
        path: &str,
        upload: bool,
        request: impl std::borrow::Borrow<http::Request>,
        body: Option<&H::Bytes>,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        self.stage(
            ResourceStage::Http,
            self.execute(path, upload, request.borrow(), body),
        )
        .await
    }

    async fn execute(
        &self,
        path: &str,
        upload: bool,
        request: &http::Request,
        body: Option<&H::Bytes>,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        // A scheduled PUT already owns the transport copy. Give the
        // transport the permit too, including across detached retries.
        let hold = match (self.pipeline.is_some(), body, request.download_limit()) {
            (true, Some(_), _) => Hold::current(),
            (_, Some(bytes), _) => self.grant()?.hold(bytes.len() as u64)?,
            (_, _, Some(limit)) => self.grant()?.hold(limit as u64)?,
            _ => Hold::current(),
        };
        self.dispatch_http(vec![path.to_owned()], upload, request, body, hold)
            .await
    }

    async fn dispatch_http(
        &self,
        paths: Vec<String>,
        upload: bool,
        request: &http::Request,
        body: Option<&H::Bytes>,
        hold: Hold,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        if body.is_some() && self.quota_exceeded() {
            return Err(H::batch_error("quota_exceeded".into()));
        }
        let host = self.host.clone();
        let generation = self.generation;
        let budget = self.host.budget();
        let started = (self.pipeline.is_some() && budget.resource_limits().is_some())
            .then(|| self.host.now());
        let reply = request
            .send_held(self.host.http(), body, hold, move || {
                host.budget().check()?;
                if let Some(queue) = host.stages() {
                    queue.check(generation.ok_or_else(|| H::invalid("Closed block session"))?)?;
                }
                let mut session = None;
                for path in &paths {
                    let current = host.session(path, upload)?;
                    if session.is_some_and(|first| first != current) {
                        return Err(H::invalid("Changed block session"));
                    }
                    session = Some(current);
                }
                session.ok_or_else(|| H::invalid("Empty transfer"))
            })
            .await?;
        if let Some(started) = started
            && self.check_generation().is_ok()
        {
            // Count actual ciphertext, never a GET limit or a control response.
            let bytes = match &reply {
                Reply::Ciphertext(data) => data.len(),
                _ => body.map_or(0, Bytes::len),
            };
            if bytes > 0 {
                let finished = self.host.now();
                budget.http_completed(sync_resources::memory::HttpSample {
                    started,
                    finished,
                    bytes: bytes as u64,
                    note_ms: self.note_queued.map(|queued| finished - queued),
                });
            }
        }
        Ok(reply)
    }

    async fn snapshot(&self, id: Id, path: &str) -> Result<Option<StateRow>, H::Error> {
        self.owned(id, &[path]).await
    }

    async fn owned(&self, id: Id, paths: &[&str]) -> Result<Option<StateRow>, H::Error> {
        let owner = self.ownership(id, paths).await?;
        if owner.has_other_owner {
            return Err(H::invalid("Block path ownership changed"));
        }
        Ok(owner.state)
    }

    async fn ownership(&self, id: Id, paths: &[&str]) -> Result<Ownership, H::Error> {
        let entry = id.to_string();
        let mut lookups = vec![Lookup::Id(entry.clone())];
        for &path in paths {
            lookups.extend([
                Lookup::LocalPath(path.into()),
                Lookup::RemotePath(path.into()),
            ]);
        }
        let mut rows = self.read_owners(lookups).await?.into_iter();
        let mut matches = rows.next().unwrap();
        let record = matches.pop();
        if !matches.is_empty() || record.as_ref().is_some_and(|r| r.entry_id != entry) {
            return Err(H::invalid("Mismatched block owner"));
        }
        if record.as_ref().is_some_and(|r| {
            r.dirty && !r.has_pending()
                || [
                    r.local_path.as_deref(),
                    r.remote_path.as_deref().filter(|_| !r.remote_deleted),
                    // Once a move has durably detached the source, a
                    // pending create owns only the remote destination.
                    r.base_path.as_deref().filter(|_| {
                        r.local_known
                            || r.dirty
                            || r.remote_v3.is_none()
                            || r.remote_revision <= r.base_revision
                    }),
                ]
                .into_iter()
                .flatten()
                .any(|p| !paths.contains(&p))
        }) {
            return Err(H::invalid("Block path ownership changed"));
        }
        Ok(Ownership {
            state: record.map(|r| r.state()),
            has_other_owner: rows.flatten().any(|r| r.entry_id != entry),
        })
    }

    // A durable journal can yield to a store change. Check the identity
    // again at publication, before the host compares the actual bytes.
    async fn still_owned(&self, expected: &StateRow, paths: &[&str]) -> Result<bool, H::Error> {
        let id = expected.entry_id.parse().map_err(H::invalid)?;
        let owner = self.ownership(id, paths).await?;
        self.check_generation()?;
        Ok(!owner.has_other_owner && owner.state.as_ref() == Some(expected))
    }

    async fn persist(&self, expected: Option<StateRow>, next: StateInput) -> Result<(), H::Error> {
        self.write_block(PushWrite::observed(expected, next, false))
            .await
    }

    async fn write_block(&self, write: PushWrite) -> Result<(), H::Error> {
        self.check_generation()?;
        if !self.write_journal(write).await? {
            return Err(H::invalid("Block snapshot changed"));
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod tests;

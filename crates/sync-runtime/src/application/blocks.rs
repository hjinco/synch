//! Block transfers and retained history for v3 sessions. Neither an upload
//! receipt nor an installation advances a cursor.
mod acknowledge;
mod attempt;
mod batch;
mod dispatch;
mod download;
mod draft;
mod legacy;
mod metadata;
pub use legacy::{RetainedVersion, WholeStage, WholeUse, WholeWork};
mod ownership;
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
pub use session::Session;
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
    mutation::digest,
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

/// A transfer observed a different local edit or owner than the one it
/// admitted. Callers must still decide whether the operation can retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransferChange {
    UploadSource,
    UploadEdit,
    UploadPlan,
    LocalMetadata,
    RenameSource,
    PathOwner,
    Destination,
    RemoteEdit,
    Authorization,
}

impl TransferChange {
    pub fn message(self) -> &'static str {
        match self {
            Self::UploadSource => sync_content::crypto::UPLOAD_SOURCE_CHANGED,
            Self::UploadEdit => "Upload edit changed",
            Self::UploadPlan => "Upload edit changed before planning",
            Self::LocalMetadata => "Local metadata edit changed",
            Self::RenameSource => "Rename source reappeared",
            Self::PathOwner => "Block path ownership changed",
            Self::Destination => "Changed block destination",
            Self::RemoteEdit => "Remote edit snapshot changed",
            Self::Authorization => "Queued edit changed during authorization",
        }
    }
}

#[allow(async_fn_in_trait)]
pub trait Host: Clone + 'static {
    #[cfg(feature = "test-support")]
    fn planned_file(&self, _entry: sync_core::EntryId, _command: crate::scheduler::trace::File) {}
    type Error: Clone;
    type Bytes: Bytes + Clone + manifest::DownloadBuffer;
    type Crypto: Crypto<Bytes = Self::Bytes, Error = Self::Error>;
    type Http: http::Host<Bytes = Self::Bytes, Error = Self::Error>;
    type Writer: Writer<Bytes = Self::Bytes, Error = Self::Error>;

    fn invalid(message: &str) -> Self::Error;
    fn invalidated(change: TransferChange) -> Self::Error {
        Self::invalid(change.message())
    }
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
    fn transfer_forbidden(error: &Self::Error) -> bool {
        Self::server_code(error).as_deref() == Some("upload_forbidden")
    }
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
    /// Recheck the attached vault and socket for a transfer without a live file.
    fn cancellation_session(&self) -> Result<NegotiatedSession, Self::Error>;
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
    /// Keep the bytes already read for the destination check. They are
    /// candidates only, and each copied range must match the new manifest.
    async fn hashed_snapshot(&self, path: &str) -> Result<(String, Self::Bytes), Self::Error> {
        let bytes = self.source(path).await?;
        Ok((digest(&FileDigest::from_buffer(&bytes).sha256), bytes))
    }
    /// A streaming host can supply one bounded candidate without retaining
    /// the entire destination in memory.
    async fn local_range(
        &self,
        _path: &str,
        _offset: u64,
        _length: u32,
    ) -> Result<Option<Self::Bytes>, Self::Error> {
        Ok(None)
    }
    /// A direct replacement prices the installed length before downloading.
    /// A larger live file needs a rescan, not a larger allocation under lock.
    async fn replacement_source(
        &self,
        path: &str,
        limit: u64,
    ) -> Result<Option<Self::Bytes>, Self::Error> {
        if !self.fits_verification(path).await? {
            return Ok(None);
        }
        let bytes = self.source(path).await?;
        Ok((bytes.len() as u64 <= limit).then_some(bytes))
    }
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
    /// A verified removal retains its original across restarts and
    /// restore_capture can publish it at a different, vacant path.
    fn supports_capture_restore(&self) -> bool {
        false
    }
    /// Atomic renames never hide a source between capture and publication.
    /// Adapters that stage a move must report an unconsumed capture even
    /// if a different file has appeared at either name.
    async fn has_displacement_capture(&self, _mutation: Id) -> Result<bool, Self::Error> {
        Ok(false)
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
    /// The merge move may already have retained a protected capture for
    /// this revision. Its subsequent conflict move must be replayable too.
    async fn move_aligned_conflict(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        revision: Revision,
    ) -> Result<bool, Self::Error> {
        self.move_checked(from, to, hash, revision).await
    }
    /// Roll back a conflict move into a vacant name. Hosts that retain a
    /// capture even after a successful move need a separate, replayable
    /// operation for the reverse direction.
    async fn undo_conflict_move(
        &self,
        copy: &str,
        destination: &str,
        hash: &str,
        revision: Revision,
    ) -> Result<bool, Self::Error> {
        self.move_checked(copy, Some(destination), hash, revision)
            .await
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
    /// A conflict can have its own protected capture, even at the
    /// revision used by an earlier rotation. A rollback in progress
    /// takes priority over either forward operation.
    async fn restore_conflict_capture(
        &self,
        path: &str,
        hash: &str,
        revision: Revision,
        aligned: bool,
    ) -> Result<bool, Self::Error> {
        if aligned {
            self.move_aligned_conflict(path, Some(path), hash, revision)
                .await
        } else {
            self.restore_capture(path, hash, revision).await
        }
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
            let (file, data) = crate::blob::read_retained_whole(
                self.cipher(),
                &bytes,
                object.root(),
                |file| object.verifies(file),
                Self::invalid,
            )
            .await?;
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

#[cfg(feature = "test-support")]
impl<H: Host, T> Blocks<'_, H, T> {
    fn planned_row(&self, entry: &str, command: impl Into<crate::scheduler::trace::File>) {
        if let Ok(id) = entry.parse() {
            self.host
                .planned_file(crate::engine::entry_id(id), command.into());
        }
    }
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

// V2 can retain a deleted local row. V3 usually omits it. Keep the
// original row for conditional writes, but neither represents a file to
// size, read or replace when installing a later restore.
fn clean_tombstone(state: &StateRow) -> bool {
    state.base.deleted
        && state.base.revision > 0
        && state.dirty.is_none()
        && state.local.as_ref().is_none_or(|local| local.deleted)
}

fn installed_file(state: &StateRow) -> Option<&Row> {
    state.local.as_ref().filter(|_| !clean_tombstone(state))
}

// Keep the actual pre-install row as the compare-and-set condition. The
// journal must not reserve a deleted name that another file can now own.
fn install_intent(old: Option<&StateRow>, entry: &str) -> StateRow {
    let mut intent = old
        .cloned()
        .unwrap_or_else(|| store::Record::empty(entry.to_owned()).state());
    if clean_tombstone(&intent) {
        intent.local = None;
    }
    intent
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
        let request = request.borrow();
        let _demand =
            self.transport(body.map_or_else(|| request.download_limit().unwrap_or(0), Bytes::len))?;
        self.stage(
            ResourceStage::Http,
            self.execute(path, upload, request, body),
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
        let hold = self.http_hold(request, body)?;
        self.dispatch_http(vec![path.to_owned()], upload, request, body, hold)
            .await
    }

    fn http_hold(
        &self,
        request: &http::Request,
        body: Option<&H::Bytes>,
    ) -> Result<Hold, H::Error> {
        // A scheduled PUT already owns the transport copy. Give the
        // transport the permit too, including across detached retries.
        let hold = match (self.pipeline.is_some(), body, request.download_limit()) {
            (true, Some(_), _) => Hold::current(),
            (_, Some(bytes), _) => self.grant()?.hold(bytes.len() as u64)?,
            (scheduled, _, Some(limit)) => {
                let bytes = self.grant()?.hold(limit as u64)?;
                if scheduled {
                    Hold::retain((bytes, Hold::current()))
                } else {
                    bytes
                }
            }
            _ => Hold::current(),
        };
        Ok(hold)
    }

    // Keep the reservation guard with the HTTP body, including when a
    // cancelled Rust future leaves a browser promise running.
    async fn begin_upload(
        &self,
        path: &str,
        request: http::Request,
        body: Option<&H::Bytes>,
        sending: Hold,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        let _demand = self.transport(body.map_or(0, Bytes::len))?;
        self.stage(ResourceStage::Http, async {
            let hold = Hold::group(vec![self.http_hold(&request, body)?, sending]);
            self.dispatch_http(vec![path.to_owned()], true, &request, body, hold)
                .await
        })
        .await
    }

    fn check_http(host: &H, generation: Option<u64>) -> Result<(), H::Error> {
        host.budget().check()?;
        if let Some(queue) = host.stages() {
            queue.check(generation.ok_or_else(|| H::invalid("Closed block session"))?)?;
        }
        Ok(())
    }

    async fn dispatch_http(
        &self,
        paths: Vec<String>,
        upload: bool,
        request: &http::Request,
        body: Option<&H::Bytes>,
        hold: Hold,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        // Recheck on every host admission, including a credential refresh.
        // A stopped upload must still be able to query its status.
        let sending = self.batches.as_ref().filter(|_| body.is_some()).cloned();
        let host = self.host.clone();
        let generation = self.generation;
        let budget = self.host.budget();
        let started = (self.pipeline.is_some() && budget.resource_limits().is_some())
            .then(|| self.host.now());
        let single = paths.len() == 1;
        let reply = request
            .send_held(self.host.http(), body, hold, move || {
                Self::check_http(&host, generation)?;
                if let Some(batches) = &sending {
                    batches.check_quota()?;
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
            .await
            .inspect_err(|error| {
                if upload {
                    self.observe_upload_error(error);
                }
            })?;
        if let Some(started) = started
            && self.check_generation().is_ok()
        {
            // Count actual ciphertext, never a GET limit or a control response.
            let bytes = match &reply {
                Reply::Ciphertext(data) => data.len(),
                _ => body.map_or(0, Bytes::len),
            };
            let finished = self.host.now();
            if bytes == 0 {
                budget.control_completed(started, finished);
            } else {
                let sample = sync_resources::memory::HttpSample {
                    started,
                    finished,
                    bytes: bytes as u64,
                    note_ms: self.note_queued.map(|queued| finished - queued),
                };
                if single && matches!(reply, Reply::Ciphertext(_)) && sample.note_ms.is_none() {
                    budget.download_completed(sample);
                } else {
                    budget.http_completed(sample);
                }
            }
        }
        Ok(reply)
    }

    async fn persist(&self, expected: Option<StateRow>, next: StateInput) -> Result<(), H::Error> {
        self.write_block(PushWrite::observed(expected, next, false))
            .await
    }

    /// Commit related entries atomically. The last owner can lose the
    /// session while the store is publishing the transaction. Leave that
    /// evidence for the new owner without reporting a stale completion.
    async fn write_set(&self, writes: Vec<PushWrite>) -> Result<bool, H::Error> {
        self.check_generation()?;
        let applied = store::run(self.tables, Op::CommitPush(writes))
            .await
            .map_err(Into::into)?;
        self.check_generation()?;
        Ok(applied)
    }

    async fn write_block(&self, write: PushWrite) -> Result<(), H::Error> {
        self.check_generation()?;
        if !self.write_journal(write).await? {
            return Err(H::invalid("Block snapshot changed"));
        }
        // The transaction may have committed while the caller lost the
        // session. Leave its durable evidence for the next owner.
        self.check_generation()
    }

    /// A host transition owns the exact encrypted request and its projected
    /// successor together. Return the successor only after the CAS and
    /// lifetime check. No second scheduler database is needed for replay.
    async fn advance(&self, (write, next): (PushWrite, StateRow)) -> Result<StateRow, H::Error> {
        self.write_block(write).await?;
        Ok(next)
    }
}

#[cfg(test)]
pub(crate) mod tests;

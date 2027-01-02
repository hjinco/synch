//! The platform provides the I/O. Queueing, replay and cursor updates stay in the runtime.
use super::*;

/// Host identity, authenticated session checks and platform byte representation.
pub trait Platform: Clone + 'static {
    type Error: Clone;
    type Bytes: Bytes + Clone + manifest::DownloadBuffer;
    type Crypto: Crypto<Bytes = Self::Bytes, Error = Self::Error>;
    fn invalid(message: &str) -> Self::Error;
    fn invalidated(change: TransferChange) -> Self::Error {
        Self::invalid(change.message())
    }
    fn is_invalidated(_error: &Self::Error) -> bool {
        false
    }
    fn uuid(&self) -> Result<Id, Self::Error>;
    fn now(&self) -> f64;
    fn cipher(&self) -> &Cipher<Self::Crypto>;
    /// Recheck the attached vault and socket for a transfer without a live file.
    fn session(&self, path: &str, direction: Direction) -> Result<NegotiatedSession, Self::Error>;
    #[cfg(feature = "test-support")]
    fn planned_file(&self, _entry: sync_core::EntryId, _command: crate::driver::trace::File) {}
    /// Observe completed transfers only after the local entry commits.
    fn file_completed(&self, _direction: Direction, _path: &str, _op: Operation, _revision: u64) {}
}

/// Per-attempt resource grants and cooperative scheduling.
#[allow(async_fn_in_trait)]
pub trait Worker: Platform {
    fn budget(&self) -> &ByteBudget<Self::Bytes, Self::Error>;
    fn stages(&self) -> Option<&StageQueue<Self::Bytes, Self::Error>>;
    /// Finish best-effort release of an acquired server read lease when
    /// a cancelled drain can no longer poll its own cleanup.
    fn cleanup(&self, task: impl Future<Output = ()> + 'static);
    /// Scope worker callbacks to this attempt only.
    fn for_grant(&self, _grant: &Grant<Self>) -> Self {
        self.clone()
    }
    /// Give the host a chance to process cancellation during buffered planning.
    async fn yield_upload(&self) -> Result<(), Self::Error> {
        self.budget().check()
    }
    /// Let already runnable host completions join a newly opened batch.
    async fn batch_turn(&self) -> Result<(), Self::Error> {
        self.budget().check()
    }
}

/// Protocol messages and transport failure classification.
#[allow(async_fn_in_trait)]
pub trait Network: Platform {
    type Http: http::Host<Bytes = Self::Bytes, Error = Self::Error>;
    async fn list(&self, request: &crate::execution::listing::Request)
    -> Result<Page, Self::Error>;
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
    fn rejected(&self, error: ServerRejection) -> Self::Error;
    /// An individual HTTP error has no transport status and must not be
    /// treated as a realtime session instruction.
    fn batch_error(code: String) -> Self::Error;
    fn http(&self) -> &Self::Http;
    /// Keep invalid envelopes distinct from a failure to obtain a reply.
    /// Existing adapters with a typed wire decoder can retain that fact
    /// here without changing the host error returned to the scheduler.
    async fn submit(
        &self,
        request: Submission<'_, '_>,
    ) -> Result<BatchReply, SubmitError<Self::Error>> {
        match request {
            Submission::Single(item) => self.commit(item).await,
            Submission::Batch(items) => self.commit_batch(items).await,
        }
        .map_err(SubmitError::Host)
    }

    async fn commit_batch(&self, mutations: &[V3Mutation<'_>]) -> Result<BatchReply, Self::Error>;
    async fn commit(&self, mutation: V3Mutation<'_>) -> Result<BatchReply, Self::Error> {
        self.commit_batch(&[mutation]).await
    }
}

pub enum Submission<'a, 'b> {
    Single(V3Mutation<'a>),
    Batch(&'b [V3Mutation<'a>]),
}

impl<'a> Submission<'a, '_> {
    pub fn items(&self) -> &[V3Mutation<'a>] {
        match self {
            Self::Single(item) => std::slice::from_ref(item),
            Self::Batch(items) => items,
        }
    }
}

pub enum SubmitError<E> {
    Host(E),
    InvalidReply(E),
}
impl<E> SubmitError<E> {
    pub fn into_inner(self) -> E {
        match self {
            Self::Host(e) | Self::InvalidReply(e) => e,
        }
    }
}

/// Observe the selected local file within the limits of an admitted read.
#[allow(async_fn_in_trait)]
pub trait FileSource: Platform {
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
        _hold: sync_resources::memory::Hold,
    ) -> Result<Self::Bytes, Self::Error> {
        let bytes = self.source(path).await?;
        if bytes.len() as u64 > limit {
            return Err(Self::invalid("Snapshot exceeds read limit"));
        }
        Ok(bytes)
    }
    fn deferred_snapshot(&self, _error: &Self::Error) -> bool {
        false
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
}

/// Conditional publication, protected moves and restore after interruption.
#[allow(async_fn_in_trait)]
pub trait FileTarget: FileSource + Worker {
    type Writer: Writer<Bytes = Self::Bytes, Error = Self::Error>;

    fn writer(&self) -> &Self::Writer;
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
    fn writes(&self, _path: &str) -> manifest::Writes {
        manifest::Writes::default()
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
            Ok::<_, Self::Error>(
                self.session(path, Direction::Download)?.protocol == SyncProtocol::V3,
            )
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
    fn buffer_unavailable() -> Self::Error {
        Self::invalid("Download buffer unavailable")
    }
}

/// Open platform-specific block streams and staging for a complete transfer.
#[allow(async_fn_in_trait)]
pub trait Host: Network + FileTarget {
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
            let (file, data) = sync_content::blob::read_retained_whole(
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
        grant: &sync_resources::memory::ContentReservation<Self::Bytes, Self::Error>,
        path: &str,
        file: FileDigest,
        replacing: bool,
    ) -> Result<impl manifest::Stage<Self>, Self::Error>;
    async fn finish_download(&self, _operation: Id) -> Result<(), Self::Error> {
        Ok(())
    }
    /// Only a fresh plan can consume an observation from the current session.
    async fn upload_source(
        &self,
        grant: &sync_resources::memory::ContentReservation<Self::Bytes, Self::Error>,
        path: &str,
        expected: FileDigest,
        reuse_observation: bool,
    ) -> Result<impl manifest::Source<Error = Self::Error, Bytes = Self::Bytes>, Self::Error>;
}

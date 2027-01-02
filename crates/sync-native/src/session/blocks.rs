use super::*;
use sync_resources::memory::{ContentReservation, Hold};
use sync_resources::transfer::Direction;
mod download;
use connection::Socket as _;
use sync_content::{
    stream::{RangeSource, SequentialSource, read_chunks},
    v3::{Id, MAX_BLOCK},
};
use sync_protocol::realtime::{NegotiatedSession, V3Mutation};
use sync_runtime::{
    execution::publication::{BatchReply, ServerRejection},
    transfer::v3::{self as blocks, FileTarget, Worker},
};

#[derive(Clone)]
struct Direct {
    grant: Option<ContentReservation<Vec<u8>, Error>>,
    policy: Policy,
    socket: Socket,
}

impl Direct {
    fn worker_hold(&self) -> Result<Hold> {
        self.grant
            .as_ref()
            .ok_or_else(|| invalid("Missing worker grant"))?
            .hold(0)
    }
}

impl blocks::Session for Run {
    async fn open_block(
        &self,
        socket: Socket,
        policy: Policy,
        _: Direction,
    ) -> Result<(Id, impl blocks::Host<Error = Error>)> {
        let vault = self.access.vault.parse().map_err(invalid)?;
        Ok((
            vault,
            Direct {
                grant: None,
                policy,
                socket,
            },
        ))
    }
}

impl blocks::Platform for Direct {
    type Error = Error;
    type Bytes = Vec<u8>;
    type Crypto = Crypto;
    fn invalid(message: &str) -> Error {
        invalid(message)
    }
    fn invalidated(change: blocks::TransferChange) -> Error {
        Error::TransferChanged(change)
    }
    fn is_invalidated(error: &Error) -> bool {
        matches!(error, Error::TransferChanged(_))
    }
    fn uuid(&self) -> Result<Id> {
        Id::from_bytes(*uuid::Uuid::new_v4().as_bytes()).map_err(invalid)
    }
    fn now(&self) -> f64 {
        local::now()
    }
    fn cipher(&self) -> &Cipher<Crypto> {
        &self.policy.host.cipher
    }
    fn session(&self, path: &str, direction: Direction) -> Result<NegotiatedSession> {
        self.policy.check_block(path, direction)?;
        self.socket.negotiated()
    }
    fn file_completed(&self, _: Direction, path: &str, _: sync_content::Operation, revision: u64) {
        if let Some(observer) = &self.policy.host.observer {
            observer.file(
                path,
                sync_runtime::transfer::events::FileStatus::FileSyncCompleted { revision },
            );
        }
    }
}

impl blocks::Worker for Direct {
    fn budget(&self) -> &ByteBudget<Vec<u8>, Error> {
        &self.policy.host.live.budget
    }
    fn stages(&self) -> Option<&sync_resources::memory::StageQueue<Self::Bytes, Self::Error>> {
        self.policy.host.live.stages.as_deref()
    }
    fn cleanup(&self, task: impl Future<Output = ()> + 'static) {
        self.policy.host.tasks.spawn(task)
    }
    fn for_grant(&self, grant: &ContentReservation<Self::Bytes, Self::Error>) -> Self {
        Self {
            grant: Some(grant.clone()),
            ..self.clone()
        }
    }
    async fn batch_turn(&self) -> Result<()> {
        tokio::task::yield_now().await;
        self.budget().check()
    }
}

impl blocks::Network for Direct {
    type Http = Access;

    async fn list(
        &self,
        request: &sync_runtime::execution::listing::Request,
    ) -> Result<blocks::Page> {
        Ok(serde_json::from_value(
            self.socket
                .request(
                    sync_protocol::realtime::Request::States,
                    serde_json::to_value(request)?,
                )
                .await?,
        )?)
    }
    async fn versions(
        &self,
        request: &serde_json::Value,
    ) -> Result<Option<sync_runtime::history::Page>> {
        Ok(Some(serde_json::from_value(
            self.socket
                .request(sync_protocol::realtime::Request::Versions, request.clone())
                .await?,
        )?))
    }
    fn server_code(error: &Error) -> Option<String> {
        match error {
            Error::Remote { code, .. } => Some(code.clone()),
            _ => None,
        }
    }
    fn http_congested(error: &Error) -> bool {
        error.congested()
    }
    fn transfer_missing(error: &Self::Error) -> bool {
        matches!(error, Error::Remote{status:Some(404),code,realtime:false,..} if code=="upload_not_found")
    }
    fn transfer_closed(error: &Self::Error) -> bool {
        matches!(error, Error::Remote{status:Some(409),code,realtime:false,..} if code=="upload_closed" || code=="upload_expired")
    }
    fn rejected(&self, error: ServerRejection) -> Error {
        Error::Remote {
            code: error.code,
            message: error.message,
            realtime: true,
            status: None,
        }
    }
    fn batch_error(code: String) -> Error {
        Error::Remote {
            message: format!("Block transfer failed ({code})"),
            code,
            realtime: false,
            status: None,
        }
    }
    fn http(&self) -> &Access {
        &self.policy.host.access
    }
    async fn commit_batch(&self, mutations: &[V3Mutation<'_>]) -> Result<BatchReply> {
        self.submit(blocks::Submission::Batch(mutations))
            .await
            .map_err(blocks::SubmitError::into_inner)
    }

    async fn submit(
        &self,
        request: blocks::Submission<'_, '_>,
    ) -> std::result::Result<BatchReply, blocks::SubmitError<Error>> {
        let response = self
            .socket
            .commit_v3(request.items())
            .await
            .map_err(blocks::SubmitError::Host)?;
        let batch: BatchReply = serde_json::from_value(response)
            .map_err(|e| blocks::SubmitError::InvalidReply(e.into()))?;
        self.policy.host.observe_commits(&batch.results);
        Ok(batch)
    }
}

impl blocks::FileSource for Direct {
    async fn verification_size(&self, path: &str) -> Result<Option<u64>> {
        Ok(self.writer().file_stat(path)?.map(|stat| stat.size as u64))
    }
    fn config_path(&self, path: &str) -> Result<sync_rules::ConfigPath> {
        self.policy.config_path(path)
    }
    async fn exclusion(&self, path: &str) -> Result<sync_rules::Exclusion> {
        let decision = self.policy.excluded(path).await?;
        if !decision.excluded() && self.writer().excluded(path)? {
            return Ok(sync_rules::Exclusion::Storage(true));
        }
        Ok(decision)
    }
    fn reader(&self) -> Option<blocks::manifest::Reader> {
        Some(blocks::manifest::Reader::Ranges)
    }
    async fn source(&self, path: &str) -> Result<Vec<u8>> {
        self.replacement_source(path, MAX_BLOCK as u64)
            .await?
            .ok_or_else(|| invalid("Manifest required"))
    }
    async fn local_range(&self, path: &str, offset: u64, length: u32) -> Result<Option<Vec<u8>>> {
        let vault = self.writer().clone();
        let path = path.to_owned();
        blocking_read_held(&self.policy.host.tasks, self.worker_hold()?, move |check| {
            check()?;
            let mut source = vault.source(&path, None)?;
            if offset.saturating_add(u64::from(length)) > source.length() {
                return Ok(None);
            }
            let mut bytes = vec![0; length as usize];
            source.read_range(offset, &mut bytes)?;
            check()?;
            Ok(Some(bytes))
        })
        .await
    }
    async fn replacement_source(&self, path: &str, limit: u64) -> Result<Option<Vec<u8>>> {
        let vault = self.writer().clone();
        let path = path.to_owned();
        blocking_read_held(&self.policy.host.tasks, self.worker_hold()?, move |check| {
            let mut source = vault.source(&path, None)?;
            if source.length() > limit.min(MAX_BLOCK as u64) {
                return Ok(None);
            }
            let mut bytes = Vec::with_capacity(source.length() as usize);
            read_chunks(&mut source, &mut [0; 16 * 1024], |chunk| {
                check()?;
                bytes.extend_from_slice(chunk);
                Ok(())
            })?;
            Ok(Some(bytes))
        })
        .await
    }
    async fn local_digest(&self, path: &str) -> Result<(String, u64)> {
        let vault = self.writer().clone();
        let path = path.to_owned();
        blocking_read_held(&self.policy.host.tasks, self.worker_hold()?, move |check| {
            vault.digest(&path, None, check)
        })
        .await
    }
}

impl blocks::FileTarget for Direct {
    type Writer = Vault;
    fn writer(&self) -> &Vault {
        &self.policy.host.vault
    }
    fn writes(&self, path: &str) -> blocks::manifest::Writes {
        let replace = self.writer().can_replace(path);
        blocks::manifest::Writes {
            create: true,
            replace_text: replace,
            replace_binary: replace,
            manifest: Some(blocks::manifest::Sink::Private {
                create: true,
                replace,
            }),
            rename: true,
            remove: true,
        }
    }
    fn supports_capture_restore(&self) -> bool {
        true
    }
    async fn move_checked(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        revision: sync_content::v3::Revision,
    ) -> Result<bool> {
        if let Some(destination) = to {
            sync_vault_io::parents(self.writer(), destination).await?;
            self.policy.check_block(destination, Direction::Download)?;
            self.policy.check_block(from, Direction::Download)?;
        }
        let vault = self.writer().clone();
        let from = from.to_owned();
        let to = to.map(str::to_owned);
        let hash = hash.to_owned();
        blocking(move || vault.move_checked(&from, to.as_deref(), &hash, revision)).await
    }
    fn staging_deferral(error: &Error) -> Option<blocks::InstallDeferral> {
        matches!(error, Error::StagingFull).then_some(blocks::InstallDeferral::DiskFull)
    }
    fn installation_deferred(&self, reason: blocks::InstallDeferral) -> Result<()> {
        use blocks::InstallDeferral::*;
        let message = match reason {
            DiskFull => "insufficient local disk space",
            UnsupportedWrite => "unsupported file operation",
            BufferUnavailable => "download buffer unavailable",
        };
        eprintln!("Download deferred: {message}.");
        Ok(())
    }
}

impl blocks::Host for Direct {
    fn can_read_whole(&self, _: sync_protocol::transport::v3::Whole) -> bool {
        true
    }
    async fn read_whole(
        &self,
        object: sync_protocol::transport::v3::Whole,
        path: &str,
        usage: blocks::WholeUse,
        work: &impl blocks::WholeWork<Self>,
        admit: impl Fn() -> Result<NegotiatedSession> + 'static,
    ) -> Result<(impl blocks::WholeStage<Self>, sync_content::v3::FileDigest)> {
        download::legacy::read(self, object, path, usage, work, move || {
            if admit()?.protocol != sync_protocol::realtime::SyncProtocol::V3 {
                return Err(invalid("Legacy read requires a v3 session"));
            }
            Ok(())
        })
        .await
    }
    async fn begin_download(
        &self,
        grant: &ContentReservation<Self::Bytes, Self::Error>,
        path: &str,
        file: sync_content::v3::FileDigest,
        replacing: bool,
    ) -> Result<impl blocks::manifest::Stage<Self>> {
        download::open_held(
            self.writer().clone(),
            path.to_owned(),
            file,
            replacing,
            self.policy.host.tasks.clone(),
            grant.hold(0)?,
        )
        .await
    }
    async fn finish_download(&self, operation: Id) -> Result<()> {
        let vault = self.writer().clone();
        blocking(move || vault.finish_replacement(&operation.to_string())).await
    }
    async fn upload_source(
        &self,
        grant: &ContentReservation<Self::Bytes, Self::Error>,
        path: &str,
        expected: sync_content::v3::FileDigest,
        _reuse_observation: bool,
    ) -> Result<impl blocks::manifest::Source<Error = Error, Bytes = Self::Bytes>> {
        manifest::open_held(
            self.writer().clone(),
            path.to_owned(),
            expected,
            self.policy.host.tasks.clone(),
            grant.hold(0)?,
            self.budget().planning_reads(),
        )
        .await
    }
}

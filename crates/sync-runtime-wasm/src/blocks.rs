use crate::{
    blob::{BlobClient, BlobFetch},
    connection::Socket,
    crypto::{self, CryptoHost, JsBytes, SyncCipher},
    platform::{Primitives, VaultFiles, hashed},
    session::Run,
    vault::Writer,
};
use std::rc::Rc;
use sync_content::{crypto::Cipher, v3::Id};
use sync_protocol::realtime::{NegotiatedSession, V3Mutation};
use sync_resources::memory::{ByteBudget, ContentReservation, Hold};
use sync_resources::transfer::Direction;
use sync_runtime::{
    driver::connection::Socket as _,
    execution::publication::{BatchReply, ServerRejection},
    session::FileOperation,
    transfer::v3 as blocks,
};
use wasm_bindgen::{JsCast, JsValue};

type Result<T> = std::result::Result<T, JsValue>;

#[derive(Clone)]
struct Direct {
    grant: Option<ContentReservation<JsBytes, JsValue>>,
    verification_limit: u64,
    policy: FileOperation<Run>,
    socket: Socket,
    cipher: SyncCipher,
    writer: Rc<Writer>,
    http: Rc<BlobClient>,
}

fn invalid(message: &str) -> JsValue {
    js_sys::Error::new(message).into()
}

impl blocks::Session for Run {
    async fn open_block(
        &self,
        socket: Socket,
        policy: FileOperation<Run>,
        direction: Direction,
    ) -> Result<(Id, impl blocks::Host<Error = JsValue>)> {
        let blobs: &BlobFetch = self.vault.as_ref();
        let vault = blobs
            .vault_id(direction.as_str())
            .await?
            .parse()
            .map_err(invalid)?;
        policy.check("block transfer")?;
        let local: &crate::local::Host = self.vault.as_ref();
        let primitives: &Primitives = self.vault.as_ref();
        Ok((
            vault,
            Direct {
                grant: None,
                verification_limit: 0,
                policy,
                socket,
                cipher: crypto::open_cipher(local)?,
                writer: Rc::new(primitives.writer()),
                http: Rc::new(blobs.blobs()),
            },
        ))
    }
}

enum Capture {
    Move,
    AlignedConflict,
    Undo,
}

impl Capture {
    fn key(self, revision: sync_content::v3::Revision) -> String {
        let suffix = match self {
            Self::Move => "",
            Self::AlignedConflict => "-f",
            Self::Undo => "-c",
        };
        format!("{}-{}{suffix}", revision.entry_id, revision.revision)
    }
}

impl Direct {
    async fn read_snapshot(
        &self,
        path: &str,
        limit: u64,
        hold: Hold,
        exact: bool,
    ) -> Result<JsBytes> {
        let limit = u32::try_from(limit).map_err(|_| invalid("Invalid snapshot limit"))?;
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        let bytes = crate::platform::bytes(
            crate::platform::wait_held(files.read_snapshot(path, limit, exact), hold).await?,
        )?;
        if bytes.0.length() > limit {
            return Err(invalid("File exceeds snapshot limit"));
        }
        Ok(bytes)
    }

    async fn read_hashed(&self, path: &str, limit: u64) -> Result<(String, JsBytes)> {
        let limit = u32::try_from(limit).map_err(|_| invalid("Invalid snapshot limit"))?;
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        let grant = self
            .grant
            .as_ref()
            .ok_or_else(|| invalid("Missing verification grant"))?;
        let hold = grant.hold(u64::from(limit))?;
        let (hash, bytes) = hashed(
            crate::platform::wait_held(files.read_and_hash(path, Some(limit)), hold).await?,
        )?;
        let length = bytes.0.length();
        if length > limit {
            return Err(invalid("File exceeds snapshot limit"));
        }
        Ok((hash, bytes))
    }

    async fn move_verified(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        operation: &str,
    ) -> Result<bool> {
        use blocks::{FileTarget as _, Worker as _};
        if let Some(path) = to {
            sync_vault_io::parents(self.writer(), path).await?;
            self.policy.check_block(path, Direction::Download)?;
        }
        self.policy.check_block(from, Direction::Download)?;
        self.budget().check()?;
        if !self.supports(if to.is_some() { "rename" } else { "remove" }) || !self.supports("read")
        {
            return Ok(false);
        }
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        let hold = self
            .grant
            .as_ref()
            .ok_or_else(|| invalid("Missing move grant"))?
            .hold(self.verification_limit)?;
        crate::platform::boolean(
            crate::platform::wait_held(
                files.move_verified(
                    from,
                    to.map_or(JsValue::NULL, JsValue::from_str),
                    hash,
                    self.verification_limit as u32,
                    operation,
                ),
                hold,
            )
            .await?,
        )
    }
    fn supports(&self, operation: &str) -> bool {
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        files
            .block_access(operation)
            .is_ok_and(|value| value == JsValue::TRUE)
    }
    fn primitives(&self) -> &Primitives {
        self.policy.host.vault.as_ref()
    }
}

fn transfer_error(error: &JsValue, status: f64, code: &str) -> bool {
    let get = |name: &str| js_sys::Reflect::get(error, &name.into()).ok();
    get("status").and_then(|s| s.as_f64()) == Some(status)
        && get("code").and_then(|s| s.as_string()).as_deref() == Some(code)
}

thread_local! {
    // Keep the error's identity across JS promises without retaining it or
    // interpreting messages from the vault adapter or server.
    static INVALIDATED: js_sys::WeakSet<JsValue> = js_sys::WeakSet::new_typed();
    static BUFFER_UNAVAILABLE: JsValue = invalid("Download buffer unavailable");
}

pub(crate) fn invalidated(error: &JsValue) -> bool {
    INVALIDATED.with(|errors| errors.has(error))
}

// JS allocation can fail even for a valid, fully reserved typed-array length.
#[wasm_bindgen::prelude::wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = Uint8Array)]
    type OutputBuffer;
    #[wasm_bindgen(constructor, catch, js_class = Uint8Array)]
    fn new(length: u32) -> Result<OutputBuffer>;
}

impl blocks::manifest::DownloadBuffer for JsBytes {
    fn allocate(length: usize) -> Option<Self> {
        let buffer = OutputBuffer::new(u32::try_from(length).ok()?).ok()?;
        Some(Self::new(buffer.unchecked_into()))
    }
    fn copy_at(&mut self, start: usize, bytes: Self) {
        self.0.set(&bytes.0, start as u32);
    }
}

impl blocks::Platform for Direct {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Crypto = CryptoHost;
    fn invalid(message: &str) -> JsValue {
        invalid(message)
    }
    fn invalidated(change: blocks::TransferChange) -> JsValue {
        let error = invalid(change.message());
        INVALIDATED.with(|errors| errors.add(&error));
        error
    }
    fn is_invalidated(error: &JsValue) -> bool {
        invalidated(error)
    }
    fn uuid(&self) -> Result<Id> {
        self.primitives().uuid()?.parse().map_err(invalid)
    }
    fn now(&self) -> f64 {
        self.primitives().now()
    }
    fn cipher(&self) -> &Cipher<CryptoHost> {
        self.cipher.inner()
    }
    fn session(&self, path: &str, direction: Direction) -> Result<NegotiatedSession> {
        self.policy.check_block(path, direction)?;
        self.socket.negotiated()
    }
    fn file_completed(
        &self,
        direction: Direction,
        path: &str,
        op: sync_content::Operation,
        revision: u64,
    ) {
        // A callback cannot invalidate a committed file.
        let _ = self.policy.host.files.event(
            direction,
            op,
            path,
            sync_runtime::transfer::events::FileStatus::FileSyncCompleted { revision },
        );
    }
}

impl blocks::Worker for Direct {
    fn budget(&self) -> &ByteBudget<JsBytes, JsValue> {
        &self.policy.host.live.budget
    }
    fn stages(&self) -> Option<&sync_resources::memory::StageQueue<Self::Bytes, Self::Error>> {
        self.policy.host.live.stages.as_deref()
    }
    fn cleanup(&self, task: impl Future<Output = ()> + 'static) {
        wasm_bindgen_futures::spawn_local(task)
    }
    fn for_grant(&self, grant: &ContentReservation<Self::Bytes, Self::Error>) -> Self {
        Self {
            grant: Some(grant.clone()),
            ..self.clone()
        }
    }
    async fn yield_upload(&self) -> Result<()> {
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        files.yield_upload().await?;
        self.budget().check()
    }
    async fn batch_turn(&self) -> Result<()> {
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        files.yield_batch().await?;
        self.budget().check()
    }
}

impl blocks::Network for Direct {
    type Http = BlobClient;
    async fn list(
        &self,
        request: &sync_runtime::execution::listing::Request,
    ) -> Result<blocks::Page> {
        let response = self
            .socket
            .request(
                sync_protocol::realtime::Request::States,
                crate::local::encode(request)?,
            )
            .await?;
        crate::local::decode(response)
    }
    async fn versions(
        &self,
        request: &serde_json::Value,
    ) -> Result<Option<sync_runtime::history::Page>> {
        let response = self
            .socket
            .request(
                sync_protocol::realtime::Request::Versions,
                crate::local::encode(request)?,
            )
            .await?;
        crate::local::decode(response).map(Some)
    }
    fn server_code(error: &JsValue) -> Option<String> {
        js_sys::Reflect::get(error, &"code".into())
            .ok()?
            .as_string()
    }
    fn http_congested(error: &JsValue) -> bool {
        sync_resources::transfer::Host::congested(&crate::transfer::Browser, error)
    }
    fn transfer_missing(error: &Self::Error) -> bool {
        transfer_error(error, 404., "upload_not_found")
    }
    fn transfer_closed(error: &Self::Error) -> bool {
        transfer_error(error, 409., "upload_closed")
            || transfer_error(error, 409., "upload_expired")
    }
    fn rejected(&self, error: ServerRejection) -> JsValue {
        self.primitives().rejected(&error)
    }
    fn batch_error(code: String) -> JsValue {
        let error = invalid(&format!("Block transfer failed ({code})"));
        let _ = js_sys::Reflect::set(&error, &"code".into(), &code.into());
        error
    }
    fn http(&self) -> &BlobClient {
        &self.http
    }
    async fn commit_batch(&self, mutations: &[V3Mutation<'_>]) -> Result<BatchReply> {
        self.submit(blocks::Submission::Batch(mutations))
            .await
            .map_err(blocks::SubmitError::into_inner)
    }
    async fn submit(
        &self,
        request: blocks::Submission<'_, '_>,
    ) -> std::result::Result<BatchReply, blocks::SubmitError<JsValue>> {
        let response = self
            .socket
            .commit_v3(request.items())
            .await
            .map_err(blocks::SubmitError::Host)?;
        crate::local::decode(response).map_err(blocks::SubmitError::InvalidReply)
    }
}

impl blocks::FileSource for Direct {
    fn limit_verification(&mut self, bytes: u64) {
        self.verification_limit = bytes;
    }
    async fn verification_size(&self, path: &str) -> Result<Option<u64>> {
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        let size = crate::platform::wait(files.verification_size(path)).await?;
        Ok(size
            .as_f64()
            .filter(|n| (0.0..=u32::MAX as f64).contains(n) && n.fract() == 0.)
            .map(|n| n as u64))
    }
    async fn fits_verification(&self, path: &str) -> Result<bool> {
        Ok(self
            .verification_size(path)
            .await?
            .is_some_and(|n| n <= self.verification_limit))
    }
    fn conflict_policy(&self) -> Result<sync_runtime::conflict::Policy> {
        let io: &crate::pull::Host = self.policy.host.vault.as_ref();
        Ok(sync_runtime::conflict::conflict_policy(
            io.policy()?.as_deref().unwrap_or_default(),
        ))
    }
    fn config_path(&self, path: &str) -> Result<sync_rules::ConfigPath> {
        self.policy.config_path(path)
    }
    async fn exclusion(&self, path: &str) -> Result<sync_rules::Exclusion> {
        let decision = self.policy.excluded(path).await?;
        if !decision.excluded() && self.primitives().hidden(path).await? {
            return Ok(sync_rules::Exclusion::Storage(true));
        }
        Ok(decision)
    }
    fn reader(&self) -> Option<blocks::manifest::Reader> {
        self.supports("read")
            .then_some(blocks::manifest::Reader::Snapshot {
                limit: u32::MAX as u64,
            })
    }
    async fn source(&self, path: &str) -> Result<JsBytes> {
        let grant = self
            .grant
            .as_ref()
            .ok_or_else(|| invalid("Missing block read grant"))?;
        let limit = self.verification_limit;
        self.read_snapshot(path, limit, grant.hold(limit)?, false)
            .await
    }
    async fn hashed_snapshot(&self, path: &str) -> Result<(String, JsBytes)> {
        self.read_hashed(path, self.verification_limit).await
    }
    async fn snapshot(&self, path: &str, limit: u64, hold: Hold) -> Result<JsBytes> {
        self.read_snapshot(path, limit, hold, true).await
    }
    fn deferred_snapshot(&self, error: &JsValue) -> bool {
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        if !files.deferred_snapshot(error) {
            return false;
        }
        if self.policy.check("snapshot retry").is_ok() {
            self.policy.host.defer_snapshot(error);
        }
        true
    }
    async fn upload_digest(&self, path: &str, limit: u64) -> Result<(String, u64)> {
        let (hash, bytes) = self.read_hashed(path, limit).await?;
        Ok((hash, u64::from(bytes.0.length())))
    }
    async fn local_digest(&self, path: &str) -> Result<(String, u64)> {
        self.upload_digest(path, self.verification_limit).await
    }
}

impl blocks::FileTarget for Direct {
    type Writer = Writer;
    fn writer(&self) -> &Writer {
        &self.writer
    }
    fn comparison(
        &self,
        path: &str,
        bytes: &JsBytes,
    ) -> Result<Option<blocks::Comparison<js_sys::JsString>>> {
        let text = match crate::vault::decode_utf8(bytes) {
            Ok(text) => text,
            Err(error) if error.is_instance_of::<js_sys::RangeError>() => {
                return Err(Self::buffer_unavailable());
            }
            // Invalid UTF-8 prevents an exact text comparison.
            Err(_) => return Ok(None),
        };
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        Ok(files
            .comparable(&text, path)?
            .then_some(blocks::Comparison::Text(text)))
    }
    fn decode_replacement(bytes: &JsBytes) -> Result<js_sys::JsString> {
        crate::vault::decode_utf8(bytes).map_err(|error| {
            if error.is_instance_of::<js_sys::RangeError>() {
                Self::buffer_unavailable()
            } else {
                invalid("Binary replacement unavailable")
            }
        })
    }
    fn writes(&self, _: &str) -> blocks::manifest::Writes {
        blocks::manifest::Writes {
            create: self.supports("create"),
            replace_text: self.supports("replaceText"),
            replace_binary: self.supports("replaceBinary"),
            manifest: Some(blocks::manifest::Sink::Buffered),
            rename: self.supports("rename"),
            remove: self.supports("remove"),
        }
    }
    fn supports_capture_restore(&self) -> bool {
        self.supports("restoreCapture")
    }
    async fn has_displacement_capture(&self, mutation: Id) -> Result<bool> {
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        crate::platform::boolean(
            crate::platform::wait(files.has_move_capture(&format!("{mutation}-0"))).await?,
        )
    }
    async fn move_checked(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        revision: sync_content::v3::Revision,
    ) -> Result<bool> {
        let operation = Capture::Move.key(revision);
        self.move_verified(from, to, hash, &operation).await
    }
    async fn move_aligned_conflict(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        revision: sync_content::v3::Revision,
    ) -> Result<bool> {
        let operation = Capture::AlignedConflict.key(revision);
        self.move_verified(from, to, hash, &operation).await
    }
    async fn undo_conflict_move(
        &self,
        copy: &str,
        destination: &str,
        hash: &str,
        revision: sync_content::v3::Revision,
    ) -> Result<bool> {
        // Protected storage retains the forward capture for open handles.
        self.move_verified(copy, Some(destination), hash, &Capture::Undo.key(revision))
            .await
    }
    fn staging_deferral(error: &JsValue) -> Option<blocks::InstallDeferral> {
        BUFFER_UNAVAILABLE
            .with(|full| full == error)
            .then_some(blocks::InstallDeferral::BufferUnavailable)
    }
    fn installation_deferred(&self, reason: blocks::InstallDeferral) -> Result<()> {
        self.policy
            .host
            .publish(sync_runtime::driver::status::Notice::InstallationDeferred { reason })
    }
    fn buffer_unavailable() -> JsValue {
        BUFFER_UNAVAILABLE.with(Clone::clone)
    }
}

impl blocks::Host for Direct {
    async fn begin_download(
        &self,
        grant: &ContentReservation<Self::Bytes, Self::Error>,
        _path: &str,
        file: sync_content::v3::FileDigest,
        _replacing: bool,
    ) -> Result<impl blocks::manifest::Stage<Self>> {
        blocks::manifest::BufferedDownload::new::<Self>(grant, file)
    }
    async fn upload_source(
        &self,
        grant: &ContentReservation<Self::Bytes, Self::Error>,
        path: &str,
        expected: sync_content::v3::FileDigest,
        reuse_observation: bool,
    ) -> Result<impl blocks::manifest::Source<Error = JsValue, Bytes = Self::Bytes>> {
        if reuse_observation
            && let Some(bytes) = self
                .policy
                .host
                .scans
                .current()
                .uploads
                .take(path, expected.sha256)
            && let Some(mtime) = bytes.observed_mtime()
        {
            return blocks::manifest::Buffered::observed(
                self.clone(),
                grant,
                path,
                expected,
                bytes,
                mtime,
            );
        }
        blocks::manifest::Buffered::open(self.clone(), grant, path, expected).await
    }
}

impl blocks::manifest::SnapshotHost for Direct {
    type Scratch = crate::plan_index::Spill;

    async fn open_scratch(&self) -> Result<Option<Self::Scratch>> {
        let store = self.policy.host.store()?;
        let open = js_sys::Reflect::get(&store, &"openPlanScratch".into())?;
        if open.is_undefined() {
            return Ok(None);
        }
        let hold = self
            .grant
            .as_ref()
            .ok_or_else(|| invalid("Missing upload grant"))?
            .hold(0)?;
        let promise = open
            .dyn_into::<js_sys::Function>()?
            .call0(&store)?
            .dyn_into::<js_sys::Promise>()?;
        // Cancellation during open must also drop the eventual scratch handle.
        let opening = Box::pin(async move {
            let index = wasm_bindgen_futures::JsFuture::from(promise).await?;
            Ok(Some(Self::Scratch::new(index.unchecked_into(), hold)))
        });
        Hold::current()
            .until(opening, wasm_bindgen_futures::spawn_local)
            .await
    }
}

#[test]
fn an_aligned_conflict_and_its_rollback_do_not_reuse_the_rotation_capture() {
    use sync_content::{Operation, v3::Revision};
    let id = "00000000-0000-4000-8000-000000000001";
    let revision = Revision {
        entry_id: id.parse().unwrap(),
        revision: 7,
        op: Operation::Upsert,
        content_ref: None,
    };
    assert_eq!(Capture::Move.key(revision), format!("{id}-7"));
    assert_eq!(Capture::AlignedConflict.key(revision), format!("{id}-7-f"));
    assert_eq!(Capture::Undo.key(revision), format!("{id}-7-c"));
}

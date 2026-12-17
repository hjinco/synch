use crate::{
    blob::{BlobClient, BlobFetch},
    connection::Socket,
    crypto::{self, CryptoHost, JsBytes, SyncCipher},
    platform::{Primitives, VaultFiles, hashed},
    push::PushHost,
    scheduler::Run,
    vault::Writer,
};
use std::rc::Rc;
use sync_content::v3::{Id, MAX_BLOCK};
use sync_runtime::{
    application::blocks,
    crypto::Cipher,
    memory::ByteBudget,
    operations::FileOperation,
    push::{
        commit::{BatchReply, ServerRejection},
        workspace::Files,
    },
    realtime::{NegotiatedSession, V3Mutation},
    scheduler::connection::Socket as _,
};
use wasm_bindgen::JsValue;

type Result<T> = std::result::Result<T, JsValue>;

#[derive(Clone)]
struct Direct {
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
        upload: bool,
    ) -> Result<(Id, impl blocks::Host<Error = JsValue>)> {
        let io: &PushHost = self.vault.as_ref();
        let blobs: &BlobFetch = io.as_ref();
        let vault = blobs
            .vault_id(if upload { "upload" } else { "download" })
            .await?
            .parse()
            .map_err(invalid)?;
        policy.check("block transfer")?;
        let local: &crate::local::Host = self.vault.as_ref();
        let primitives: &Primitives = self.vault.as_ref();
        Ok((
            vault,
            Direct {
                policy,
                socket,
                cipher: crypto::open_cipher(local)?,
                writer: Rc::new(primitives.writer()),
                http: Rc::new(blobs.blobs()),
            },
        ))
    }
}

impl Direct {
    fn primitives(&self) -> &Primitives {
        self.policy.host.vault.as_ref()
    }
}

fn transfer_error(error: &JsValue, status: f64, code: &str) -> bool {
    let get = |name: &str| js_sys::Reflect::get(error, &name.into()).ok();
    get("status").and_then(|s| s.as_f64()) == Some(status)
        && get("code").and_then(|s| s.as_string()).as_deref() == Some(code)
}

impl blocks::manifest::DownloadBuffer for JsBytes {
    fn allocate(length: usize) -> Self {
        Self(js_sys::Uint8Array::new_with_length(length as u32))
    }
    fn copy_at(&mut self, start: usize, bytes: Self) {
        self.0.set(&bytes.0, start as u32);
    }
}

impl blocks::Host for Direct {
    type Error = JsValue;
    type Crypto = CryptoHost;
    type Bytes = JsBytes;
    type Writer = Writer;
    type Http = BlobClient;
    fn invalid(message: &str) -> JsValue {
        invalid(message)
    }
    async fn list(&self, request: &sync_runtime::pull::Request) -> Result<blocks::Page> {
        let response = self
            .socket
            .request(
                sync_runtime::realtime::Request::States,
                crate::local::encode(request)?,
            )
            .await?;
        crate::local::decode(response)
    }
    fn server_code(error: &JsValue) -> Option<String> {
        js_sys::Reflect::get(error, &"code".into())
            .ok()?
            .as_string()
    }
    fn transfer_missing(error: &Self::Error) -> bool {
        transfer_error(error, 404., "upload_not_found")
    }
    fn transfer_closed(error: &Self::Error) -> bool {
        transfer_error(error, 409., "upload_closed")
    }
    fn cache(&self) -> Result<blocks::Cache<Self::Bytes, Self::Error>> {
        self.policy.host.live.retry_cache()
    }
    fn rejected(&self, error: ServerRejection) -> JsValue {
        let io: &PushHost = self.policy.host.vault.as_ref();
        io.rejected(&error)
    }
    fn uuid(&self) -> Result<Id> {
        self.primitives().uuid()?.parse().map_err(invalid)
    }
    fn now(&self) -> f64 {
        self.primitives().now()
    }
    fn http(&self) -> &BlobClient {
        &self.http
    }
    fn writer(&self) -> &Writer {
        &self.writer
    }
    fn budget(&self) -> &ByteBudget<JsBytes, JsValue> {
        &self.policy.host.live.budget
    }
    fn cipher(&self) -> &Cipher<CryptoHost> {
        self.cipher.inner()
    }
    fn session(&self, path: &str, upload: bool) -> Result<NegotiatedSession> {
        self.policy.check_block(path, upload)?;
        self.socket.negotiated()
    }
    fn comparable(&self, path: &str, bytes: &JsBytes) -> Result<bool> {
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        files.comparable(&bytes.0, path)
    }
    async fn allowed(&self, path: &str) -> Result<bool> {
        Ok(
            !self.policy.excluded(path).await?.excluded()
                && !self.primitives().hidden(path).await?,
        )
    }
    async fn source(&self, path: &str) -> Result<JsBytes> {
        self.writer.read_block(path).await
    }
    async fn local_digest(&self, path: &str) -> Result<(String, u64)> {
        let files: &VaultFiles = self.policy.host.vault.as_ref();
        let (hash, bytes) = hashed(files.read_and_hash(path, Some(MAX_BLOCK as u32)).await?)?;
        let length = bytes.0.length();
        if length > MAX_BLOCK as u32 {
            return Err(invalid("File exceeds snapshot limit"));
        }
        Ok((hash, u64::from(length)))
    }
    fn supports_move(&self, length: u64) -> bool {
        length <= MAX_BLOCK as u64
    }
    async fn begin_download(
        &self,
        _path: &str,
        file: sync_content::v3::FileDigest,
    ) -> Result<impl blocks::manifest::Stage<Self>> {
        blocks::manifest::BufferedDownload::new::<Self>(file)
    }
    async fn manifest_source(
        &self,
        path: &str,
        expected: sync_content::v3::FileDigest,
    ) -> Result<impl blocks::manifest::Source<Error = JsValue, Bytes = Self::Bytes>> {
        blocks::manifest::Buffered::open(self.clone(), path, expected).await
    }
    async fn commit(&self, mutation: V3Mutation<'_>) -> Result<BatchReply> {
        self.socket.commit_v3(mutation).await
    }
}

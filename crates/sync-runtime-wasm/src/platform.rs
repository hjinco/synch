//! Shared JavaScript file, byte reservation and transfer primitives.
pub(crate) use crate::transfer::callbacks::Transfer;
use crate::{crypto::JsBytes, memory::ContentReservation};
use js_sys::{Error, Promise, Reflect, Uint8Array};
use sync_content::ports;
use sync_resources::memory::Hold;

use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    // One host object. Each Rust operation borrows only the primitives it uses.
    // wasm-bindgen extends provides typed views without JS wrappers or copies.
    #[wasm_bindgen(
        extends = Primitives,
        extends = VaultFiles,
        extends = crate::local::Host,
        extends = crate::blob::BlobFetch,
        extends = crate::pull::Host,
        extends = crate::push::PushHost,
        extends = crate::local::scan::Scan,
        extends = crate::config::Io,
        extends = crate::history::Host,
        extends = crate::recovery::RecoveryHost,
        typescript_type = "import('../host/vault').VaultPlatform"
    )]
    #[derive(Clone)]
    pub type Vault;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn vault(this: &crate::connection::Io) -> Vault;

    // All operation views share these imports on the same vault object.
    #[derive(Clone)]
    pub type Primitives;
    #[wasm_bindgen(method)]
    fn rejection(this: &Primitives, code: &str, message: &str) -> JsValue;
    #[wasm_bindgen(method, catch, js_name=hidden)]
    fn js_hidden(this: &Primitives, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name=same)]
    fn js_same(this: &Primitives, a: &str, b: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name=exists)]
    async fn js_exists(this: &Primitives, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn writer(this: &Primitives) -> crate::vault::Writer;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn uuid(this: &Primitives) -> Result<String, JsValue>;
    #[wasm_bindgen(method)]
    pub(crate) fn now(this: &Primitives) -> f64;
    #[wasm_bindgen(method, getter, js_name=checkHidden)]
    pub(crate) fn check_hidden(this: &Primitives) -> bool;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn aliases(this: &Primitives) -> bool;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn concurrency(this: &Primitives) -> Option<f64>;
    #[wasm_bindgen(method, getter, js_name=atomicWrites)]
    pub(crate) fn atomic_writes(this: &Primitives) -> bool;
    #[wasm_bindgen(method, getter, js_name=captureReplacements)]
    pub(crate) fn capture_replacements(this: &Primitives) -> bool;

    #[derive(Clone)]
    pub type Files;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn read(this: &Files, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn hash(this: &Files, bytes: &Uint8Array) -> Result<Promise, JsValue>;
    #[wasm_bindgen(extends = Files)]
    #[derive(Clone)]
    pub type VaultFiles;
    #[wasm_bindgen(method, catch, js_name = blockAccess)]
    pub(crate) fn block_access(this: &VaultFiles, operation: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, js_name = changed)]
    fn files_changed(this: &VaultFiles, paths: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, catch, js_name = verificationSize)]
    pub(crate) fn verification_size(this: &VaultFiles, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hasMoveCapture)]
    pub(crate) fn has_move_capture(this: &VaultFiles, operation: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = moveVerifiedFile)]
    pub(crate) fn move_verified(
        this: &VaultFiles,
        from: &str,
        to: JsValue,
        hash: &str,
        limit: u32,
        operation: &str,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = yieldBatch)]
    pub(crate) async fn yield_batch(this: &VaultFiles) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = yieldUpload)]
    pub(crate) async fn yield_upload(this: &VaultFiles) -> Result<(), JsValue>;
    type SnapshotMismatch;
    #[wasm_bindgen(method, getter)]
    fn path(this: &SnapshotMismatch) -> String;
    #[wasm_bindgen(method, getter)]
    fn check(this: &SnapshotMismatch) -> String;
    #[wasm_bindgen(method, js_name = isSnapshotMismatch)]
    pub(crate) fn is_snapshot_mismatch(this: &VaultFiles, error: &JsValue) -> bool;
    #[wasm_bindgen(method, js_name = deferredSnapshot)]
    pub(crate) fn deferred_snapshot(this: &VaultFiles, error: &JsValue) -> bool;
    #[wasm_bindgen(method, catch, js_name = readSnapshot)]
    pub(crate) fn read_snapshot(
        this: &VaultFiles,
        path: &str,
        max_bytes: u32,
        exact: bool,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = readAndHash)]
    pub(crate) fn read_and_hash(
        this: &VaultFiles,
        path: &str,
        max_bytes: Option<u32>,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn size(this: &VaultFiles, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn comparable(
        this: &VaultFiles,
        text: &JsValue,
        path: &str,
    ) -> Result<bool, JsValue>;

}

impl VaultFiles {
    pub(crate) fn uses_snapshot(&self) -> bool {
        self.block_access("snapshot")
            .is_ok_and(|value| value == JsValue::TRUE)
    }
}

pub(crate) fn boolean(value: JsValue) -> Result<bool, JsValue> {
    value
        .as_bool()
        .ok_or_else(|| Error::new("Expected a boolean from the vault").into())
}

impl Primitives {
    pub(crate) fn rejected(
        &self,
        error: &sync_runtime::execution::publication::ServerRejection,
    ) -> JsValue {
        self.rejection(&error.code, &error.message)
    }

    pub(crate) async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        boolean(wait_held(self.js_hidden(path), Hold::default()).await?)
    }
    pub(crate) async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        boolean(wait_held(self.js_same(a, b), Hold::default()).await?)
    }
    pub(crate) async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        boolean(self.js_exists(path).await?)
    }
}

pub(crate) async fn wait(promise: Result<Promise, JsValue>) -> Result<JsValue, JsValue> {
    JsFuture::from(promise?).await
}

pub(crate) fn bytes(value: JsValue) -> Result<JsBytes, JsValue> {
    value
        .dyn_into::<Uint8Array>()
        .map(JsBytes::new)
        .map_err(|_| Error::new("Expected file bytes").into())
}

pub(crate) fn get(value: &JsValue, key: &str) -> Result<JsValue, JsValue> {
    Reflect::get(value, &key.into())
}

impl crate::session::Run {
    pub(crate) fn defer_snapshot(&self, error: &JsValue) {
        let files: &VaultFiles = self.vault.as_ref();
        if files.is_snapshot_mismatch(error) {
            let mismatch: &SnapshotMismatch = error.unchecked_ref();
            self.engine
                .defer_snapshot(self, mismatch.path(), mismatch.check());
        }
    }
}

pub(crate) fn hashed(result: JsValue) -> Result<(String, JsBytes), JsValue> {
    let hash = get(&result, "hash")?
        .as_string()
        .ok_or_else(|| Error::new("Expected a content hash"))?;
    Ok((hash, bytes(get(&result, "bytes")?)?))
}

#[derive(Clone)]
pub struct Platform<J, T = ()> {
    pub(crate) js: J,
    pub(crate) cipher: crate::crypto::SyncCipher,
    pub(crate) context: T,
}

impl<J: AsRef<Files>, T> ports::Read for Platform<J, T> {
    async fn read(&self, path: &str) -> Result<JsBytes, JsValue> {
        self.read_held(path, Default::default()).await
    }
    async fn read_held(&self, path: &str, hold: Hold) -> Result<JsBytes, JsValue> {
        bytes(wait_held(self.js.as_ref().read(path), hold).await?)
    }
}
impl<J: AsRef<Files>, T> ports::Hash for Platform<J, T> {
    type Error = JsValue;
    type Bytes = JsBytes;
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        self.hash_held(input, Default::default()).await
    }
    async fn hash_held(&self, input: JsBytes, hold: Hold) -> Result<(String, JsBytes), JsValue> {
        if let Some(hash) = sync_platform::Bytes::snapshot_sha256(&input) {
            return Ok((sync_runtime::execution::mutation::digest(&hash), input));
        }
        hashed(wait_held(self.js.as_ref().hash(&input.0), hold).await?)
    }
}
impl<J: AsRef<Files>, T> ports::Stages<JsValue> for Platform<J, T> {
    type Transfer = Transfer;
    async fn begin(&self, transfer: &Transfer, stage: &str) -> Result<(), JsValue> {
        transfer.begin(stage).await
    }
    fn end(&self, transfer: &Transfer, stage: &str, ok: bool) -> Result<(), JsValue> {
        transfer.end(stage, ok)
    }
}

impl<J: std::ops::Deref<Target = VaultFiles> + AsRef<Files> + AsRef<Primitives>, T>
    sync_vault_io::VaultContent for Platform<J, T>
{
    type Reservation = ContentReservation;
    async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        Primitives::exists(self.js.as_ref(), path).await
    }
    async fn size(&self, path: &str) -> Result<f64, JsValue> {
        wait(self.js.size(path))
            .await?
            .as_f64()
            .ok_or_else(|| Error::new("Expected a file size").into())
    }
    async fn read_and_hash(
        &self,
        path: &str,
        size: f64,
        hold: Hold,
    ) -> Result<(String, JsBytes), JsValue> {
        let limit = if self.js.uses_snapshot() {
            if !(0.0..=u32::MAX as f64).contains(&size) || size.fract() != 0. {
                return Err(Error::new("Invalid verification size").into());
            }
            Some(size as u32)
        } else {
            None
        };
        match wait_held(self.js.read_and_hash(path, limit), hold).await {
            Err(error)
                if limit.is_some()
                    && self.js.deferred_snapshot(&error)
                    && !self.js.is_snapshot_mismatch(&error) =>
            {
                Err(self.js.files_changed(vec![path.into()]))
            }
            result => hashed(result?),
        }
    }
    async fn hash_file(
        &self,
        path: &str,
        reservation: &ContentReservation,
    ) -> Result<String, JsValue> {
        let size = self.size(path).await?;
        if !self.js.uses_snapshot() {
            return self
                .verified_read(path, size, reservation)
                .await
                .map(|(hash, _)| hash);
        }
        // Verification does not retain its input. Release each read before
        // the next check, even when the same path is verified several times.
        let hold = reservation
            .hold(2 * crate::local::byte_count(size)?)
            .map_err(|_| self.js.files_changed(vec![path.into()]))?;
        Ok(self.read_and_hash(path, size, hold).await?.0)
    }
    fn comparable(&self, text: &JsBytes, path: &str) -> Result<bool, JsValue> {
        self.js.comparable(&text.0, path)
    }
}

/// Dropping a Rust future cannot cancel a JS promise or reclaim the
/// transferred ArrayBuffer. Only detach a waiter on the cancellation path.
pub(crate) async fn wait_held(
    promise: Result<Promise, JsValue>,
    hold: Hold,
) -> Result<JsValue, JsValue> {
    hold.until(JsFuture::from(promise?), wasm_bindgen_futures::spawn_local)
        .await
}

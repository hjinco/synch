//! Sync envelope formats on JavaScript crypto primitives. Payload bytes stay
//! in JavaScript buffers. Only metadata and fixed-size framing enter Wasm.

use std::rc::Rc;

use js_sys::{Error, Object, Promise, Reflect, Uint8Array};
use sync_platform::{AES_GCM_NONCE_BYTES, Bytes, Crypto};
use sync_runtime::{
    Operation,
    crypto::{self, BLOB_USAGE, Cipher},
    mutation::Context,
    pull::Metadata,
    push::ports::{MetadataContext, MetadataCrypto, MetadataReader},
};
use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./crypto/web-crypto').CryptoHost")]
    pub type CryptoHost;
    #[wasm_bindgen(method, catch, js_name = sealFile)]
    fn seal_file(
        this: &CryptoHost,
        secret: &JsValue,
        reader: &JsValue,
        path: &str,
        size: f64,
        frame: JsValue,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = deriveAesKey)]
    fn derive_aes_key(this: &CryptoHost, secret: &JsValue, info: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn seal(
        this: &CryptoHost,
        key: &JsValue,
        nonce: Uint8Array,
        aad: Uint8Array,
        header: Uint8Array,
        plaintext: &Uint8Array,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn open(
        this: &CryptoHost,
        key: &JsValue,
        nonce: Uint8Array,
        aad: Uint8Array,
        sealed: &Uint8Array,
        start: u32,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn random(this: &CryptoHost, length: u32) -> Result<JsValue, JsValue>;
}

#[derive(Clone)]
pub struct JsBytes(pub(crate) Uint8Array);

impl Bytes for JsBytes {
    fn len(&self) -> usize {
        self.0.length() as usize
    }
    fn read(&self, offset: usize, out: &mut [u8]) {
        self.0
            .subarray(offset as u32, (offset + out.len()) as u32)
            .copy_to(out);
    }
    fn from_vec(bytes: Vec<u8>) -> Self {
        Self(Uint8Array::from(bytes.as_slice()))
    }
    fn to_vec(&self) -> Vec<u8> {
        self.0.to_vec()
    }
}

// Inputs are copied out of linear memory because hosts may await before reading them.
fn array(bytes: &[u8]) -> Uint8Array {
    Uint8Array::from(bytes)
}

async fn bytes(promise: Result<Promise, JsValue>) -> Result<JsBytes, JsValue> {
    JsFuture::from(promise?)
        .await?
        .dyn_into()
        .map(JsBytes)
        .map_err(|_| Error::new("Crypto host returned invalid bytes").into())
}

pub struct Host(CryptoHost);

impl crypto::StreamCrypto for Host {
    type Reader = JsValue;
    async fn seal_file(
        &self,
        secret: &JsValue,
        reader: &JsValue,
        path: &str,
        size: f64,
        frame: crypto::BlobFrame,
    ) -> Result<(String, JsBytes), JsValue> {
        use crate::platform::{get, wait};
        let frame = object(&[
            ("header", array(&frame.header).into()),
            ("nonce", array(&frame.nonce()).into()),
            ("aad", array(&frame.aad).into()),
            ("info", BLOB_USAGE.into()),
            ("outputSize", encrypted_blob_size(size).into()),
        ])?;
        let sealed = wait(self.0.seal_file(secret, reader, path, size, frame)).await?;
        Ok((
            get(&sealed, "hash")?
                .as_string()
                .ok_or_else(|| Error::new("Expected a file hash"))?,
            crate::platform::bytes(get(&sealed, "encryptedBytes")?)?,
        ))
    }
}

impl Crypto for Host {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Secret = JsValue;
    type Key = JsValue;

    async fn derive_aes_key(&self, secret: &JsValue, info: &str) -> Result<JsValue, JsValue> {
        JsFuture::from(self.0.derive_aes_key(secret, info)?).await
    }
    async fn seal(
        &self,
        key: &JsValue,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &JsBytes,
    ) -> Result<JsBytes, JsValue> {
        bytes(
            self.0
                .seal(key, array(nonce), array(aad), array(header), &plaintext.0),
        )
        .await
    }
    async fn open(
        &self,
        key: &JsValue,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &JsBytes,
        start: usize,
    ) -> Result<JsBytes, JsValue> {
        bytes(
            self.0
                .open(key, array(nonce), array(aad), &sealed.0, start as u32),
        )
        .await
    }
    fn random(&self, out: &mut [u8]) -> Result<(), JsValue> {
        let bytes: Uint8Array = self
            .0
            .random(out.len() as u32)?
            .dyn_into()
            .map_err(|_| Error::new("Crypto host returned invalid random bytes"))?;
        if bytes.length() as usize != out.len() {
            return Err(Error::new("Crypto host returned the wrong number of random bytes").into());
        }
        bytes.copy_to(out);
        Ok(())
    }
}

fn error(error: crypto::Error<JsValue>) -> JsValue {
    match error {
        crypto::Error::Host(error) => error,
        crypto::Error::Format(message) => Error::new(&message).into(),
    }
}

fn operation(op: &str) -> Result<Operation, JsValue> {
    match op {
        "upsert" => Ok(Operation::Upsert),
        "delete" => Ok(Operation::Delete),
        _ => Err(Error::new("Invalid sync metadata operation").into()),
    }
}

fn revision(revision: f64) -> Result<u64, JsValue> {
    if revision.fract() == 0.0 && (0.0..=u64::MAX as f64).contains(&revision) {
        Ok(revision as u64)
    } else {
        Err(Error::new("Invalid sync metadata revision").into())
    }
}

fn object(fields: &[(&str, JsValue)]) -> Result<JsValue, JsValue> {
    let object = Object::new();
    for (name, value) in fields {
        Reflect::set(&object, &(*name).into(), value)?;
    }
    Ok(object.into())
}

/// One vault key. Derived keys stay in the host and are cached per format.
#[wasm_bindgen]
#[derive(Clone)]
pub struct SyncCipher(Rc<Cipher<Host>>);

pub(crate) type OperationCipher = crypto::OperationCipher<SyncCipher>;

#[wasm_bindgen]
extern "C" {
    #[derive(Clone)]
    pub type KeySource;
    #[wasm_bindgen(method, getter, js_name = webCrypto)]
    fn web_crypto(this: &KeySource) -> CryptoHost;
    #[wasm_bindgen(method, catch, js_name = getRemoteVaultKey)]
    fn key(this: &KeySource) -> Result<Uint8Array, JsValue>;
}

pub(crate) fn open_cipher(source: &impl AsRef<KeySource>) -> Result<SyncCipher, JsValue> {
    let source = source.as_ref();
    Ok(SyncCipher::new(source.web_crypto(), source.key()?))
}

impl SyncCipher {
    pub(crate) async fn seal_file(
        &self,
        reader: &JsValue,
        path: &str,
        size: f64,
        blob_id: &str,
    ) -> Result<(String, JsBytes), JsValue> {
        self.0
            .encrypt_file(reader, path, size, blob_id)
            .await
            .map_err(error)
    }
    pub(crate) fn inner(&self) -> &Cipher<Host> {
        &self.0
    }
    pub(crate) async fn seal(
        &self,
        metadata: &Metadata,
        context: &Context<'_>,
    ) -> Result<String, JsValue> {
        self.0
            .encrypt_metadata(metadata, context)
            .await
            .map_err(error)
    }
    pub(crate) async fn open(
        &self,
        envelope: &str,
        context: &Context<'_>,
    ) -> Result<Metadata, JsValue> {
        self.0
            .decrypt_metadata(envelope, context)
            .await
            .map_err(error)
    }
    pub(crate) async fn rebind(
        &self,
        envelope: &str,
        from: &Context<'_>,
        to: &Context<'_>,
    ) -> Result<String, JsValue> {
        self.0
            .rebind_metadata(envelope, from, to)
            .await
            .map_err(error)
    }
}

impl MetadataReader for SyncCipher {
    type Error = JsValue;
    async fn path(&self, envelope: &str, context: &MetadataContext) -> Result<String, JsValue> {
        Ok(self.open(envelope, &context.context()).await?.path)
    }
}

impl MetadataCrypto for SyncCipher {
    type Error = JsValue;
    async fn rebind(
        &self,
        envelope: &str,
        from: &MetadataContext,
        to: &MetadataContext,
    ) -> Result<String, JsValue> {
        SyncCipher::rebind(self, envelope, &from.context(), &to.context()).await
    }
}

#[wasm_bindgen]
impl SyncCipher {
    #[wasm_bindgen(constructor)]
    pub fn new(host: CryptoHost, secret: Uint8Array) -> Self {
        Self(Rc::new(Cipher::new(Host(host), secret.into())))
    }

    #[wasm_bindgen(js_name = encryptMetadata)]
    pub async fn encrypt_metadata(
        &self,
        path: String,
        hash: Option<String>,
        entry_id: &str,
        revision_number: f64,
        op: &str,
        blob_id: Option<String>,
    ) -> Result<String, JsValue> {
        let context = Context {
            entry_id,
            revision: revision(revision_number)?,
            op: operation(op)?,
            blob_id: blob_id.as_deref(),
        };
        self.0
            .encrypt_metadata(&Metadata { path, hash }, &context)
            .await
            .map_err(error)
    }

    #[wasm_bindgen(
        js_name = decryptMetadata,
        unchecked_return_type = "import('./entries').SyncedEntryMetadata"
    )]
    pub async fn decrypt_metadata(
        &self,
        envelope: &str,
        entry_id: &str,
        revision_number: f64,
        op: &str,
        blob_id: Option<String>,
    ) -> Result<JsValue, JsValue> {
        let context = Context {
            entry_id,
            revision: revision(revision_number)?,
            op: operation(op)?,
            blob_id: blob_id.as_deref(),
        };
        let metadata = self
            .0
            .decrypt_metadata(envelope, &context)
            .await
            .map_err(error)?;
        object(&[
            ("path", metadata.path.into()),
            ("hash", metadata.hash.map_or(JsValue::NULL, Into::into)),
        ])
    }

    #[wasm_bindgen(js_name = encryptBlob)]
    pub async fn encrypt_blob(
        &self,
        plaintext: Uint8Array,
        blob_id: &str,
    ) -> Result<Uint8Array, JsValue> {
        Ok(self
            .0
            .encrypt_blob(&JsBytes(plaintext), blob_id)
            .await
            .map_err(error)?
            .0)
    }

    #[wasm_bindgen(js_name = decryptBlob)]
    pub async fn decrypt_blob(
        &self,
        envelope: Uint8Array,
        blob_id: &str,
    ) -> Result<Uint8Array, JsValue> {
        Ok(self
            .0
            .decrypt_blob(&JsBytes(envelope), blob_id)
            .await
            .map_err(error)?
            .0)
    }

    #[wasm_bindgen(js_name = encryptFile, unchecked_return_type = "{ hash: string; encryptedBytes: Uint8Array }")]
    pub async fn encrypt_file(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./content/native-files').NativeFileAccess")]
        reader: JsValue,
        path: String,
        size: f64,
        blob_id: String,
    ) -> Result<JsValue, JsValue> {
        let (hash, bytes) = self.seal_file(&reader, &path, size, &blob_id).await?;
        object(&[("hash", hash.into()), ("encryptedBytes", bytes.0.into())])
    }
}

/// Exact v2 envelope size. Sizes are JavaScript numbers, which exceed `usize` here.
#[wasm_bindgen(js_name = encryptedBlobSize)]
pub fn encrypted_blob_size(plaintext: f64) -> f64 {
    plaintext + crypto::encrypted_blob_size(0) as f64
}

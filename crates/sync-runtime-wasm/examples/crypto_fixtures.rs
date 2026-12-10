//! Test peers use the same envelope implementation and JS primitives as production.
#[path = "../src/crypto_host.rs"]
mod crypto_host;
use crypto_host::{CryptoHost, JsBytes, error, object};
use js_sys::{Error, Uint8Array};
use sync_runtime::{Operation, crypto::Cipher, mutation::Context, mutation::Metadata};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = encryptedBlobSize)]
pub fn encrypted_blob_size(plaintext: f64) -> f64 {
    crypto_host::encrypted_blob_size(plaintext)
}

#[wasm_bindgen]
pub struct SyncCipher(Cipher<CryptoHost>);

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

#[wasm_bindgen]
impl SyncCipher {
    #[wasm_bindgen(constructor)]
    pub fn new(host: CryptoHost, secret: Uint8Array) -> Self {
        Self(Cipher::new(host, secret.into()))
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
        unchecked_return_type = "import('../../src/store/entries').SyncedEntryMetadata"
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
        #[wasm_bindgen(
            unchecked_param_type = "import('../../src/content/native-files').NativeFileAccess"
        )]
        reader: JsValue,
        path: String,
        size: f64,
        blob_id: String,
    ) -> Result<JsValue, JsValue> {
        let (hash, bytes) = self
            .0
            .encrypt_file(&reader, &path, size, &blob_id)
            .await
            .map_err(error)?;
        object(&[("hash", hash.into()), ("encryptedBytes", bytes.0.into())])
    }
}

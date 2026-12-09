//! Sync envelope formats on JavaScript crypto primitives. Payload bytes stay
//! in JavaScript buffers. Only metadata and fixed-size framing enter Wasm.

use std::rc::Rc;

use crate::crypto_host::{CryptoHost, error};
pub(crate) use crate::crypto_host::{Host, JsBytes};
use js_sys::Uint8Array;
use sync_runtime::{
    crypto::{self, Cipher},
    mutation::Context,
    pull::Metadata,
    push::ports::{MetadataContext, MetadataCrypto, MetadataReader},
};
use wasm_bindgen::prelude::*;

/// One vault key. Derived keys stay in the host and are cached per format.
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
    Ok(SyncCipher(Rc::new(Cipher::new(
        Host(source.web_crypto()),
        source.key()?.into(),
    ))))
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

//! Sync envelope formats. Each format derives its own key from the vault key
//! and binds the ciphertext to its location with authenticated data. See
//! `packages/sync-runtime/tests/fixtures/README.md` for the wire layout.

use std::cell::{OnceCell, RefCell};

use base64::{
    Engine,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig, general_purpose::STANDARD},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sync_platform::{AES_GCM_NONCE_BYTES as NONCE_BYTES, Bytes, Crypto, trim_js};

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Upsert,
    Delete,
}

#[derive(Clone, Deserialize, Serialize, Debug)]
pub struct Metadata {
    pub path: String,
    pub hash: Option<String>,
}

/// Values bound to metadata as authenticated data. All fields must match
/// the revision being read or written.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Context<'a> {
    pub entry_id: &'a str,
    pub revision: u64,
    pub op: Operation,
    pub blob_id: Option<&'a str>,
}

impl<'a> Context<'a> {
    /// The metadata of a pending mutation is sealed for the revision after its base.
    pub fn pending(
        entry_id: &'a str,
        op: Operation,
        blob_id: Option<&'a str>,
        base_revision: u64,
    ) -> Option<Self> {
        Some(Self {
            entry_id,
            revision: base_revision.checked_add(1)?,
            op,
            blob_id,
        })
    }
}

mod blob_v2;
pub(crate) mod v3;
pub use blob_v2::{BLOB_HEADER_BYTES, encrypted_blob_size};

/// One cipher per operation, including retries. A failed key lookup does not
/// initialize the slot. Cloning a handle keeps in-flight work alive.
pub struct OperationCipher<C>(OnceCell<C>);

impl<C> Default for OperationCipher<C> {
    fn default() -> Self {
        Self(OnceCell::new())
    }
}

impl<C: Clone> OperationCipher<C> {
    pub fn ready(cipher: C) -> Self {
        Self(OnceCell::from(cipher))
    }

    pub fn get<E>(&self, open: impl FnOnce() -> Result<C, E>) -> Result<C, E> {
        if let Some(cipher) = self.0.get() {
            return Ok(cipher.clone());
        }
        let cipher = open()?;
        Ok(self.0.get_or_init(|| cipher).clone())
    }
}

const METADATA_VERSION: u8 = 1;
pub const METADATA_USAGE: &str = "sync-metadata:v1";
pub const UPLOAD_SOURCE_CHANGED: &str = "Upload source changed";

#[derive(Debug, PartialEq)]
pub enum Error<E> {
    Host(E),
    Format(String),
    /// Local bytes changed after the upload was planned.
    UploadSourceChanged,
}

impl<E> Error<E> {
    /// Keep host errors intact so cancellation and retry checks can identify them.
    pub fn into_host(self, invalid: impl FnOnce(&str) -> E) -> E {
        match self {
            Self::Host(error) => error,
            Self::Format(message) => invalid(&message),
            Self::UploadSourceChanged => invalid(UPLOAD_SOURCE_CHANGED),
        }
    }
}

fn format<E>(message: impl Into<String>) -> Error<E> {
    Error::Format(message.into())
}

/// Encrypts and decrypts sync payloads for one vault key. Derived keys are
/// cached for the lifetime of the value.
pub struct Cipher<C: Crypto> {
    crypto: C,
    secret: C::Secret,
    metadata: RefCell<Option<C::Key>>,
    blob: RefCell<Option<C::Key>>,
}

impl<C: Crypto> Cipher<C> {
    pub fn new(crypto: C, secret: C::Secret) -> Self {
        Self {
            crypto,
            secret,
            metadata: RefCell::new(None),
            blob: RefCell::new(None),
        }
    }

    pub async fn encrypt_metadata(
        &self,
        metadata: &Metadata,
        context: &Context<'_>,
    ) -> Result<String, Error<C::Error>> {
        let key = self.key(&self.metadata, METADATA_USAGE).await?;
        let nonce = self.nonce()?;
        let plaintext =
            serde_json::to_vec(metadata).map_err(|_| format("Invalid sync metadata."))?;
        let sealed = self
            .crypto
            .seal(
                &key,
                &nonce,
                &metadata_aad(context),
                &[],
                &C::Bytes::from_vec(plaintext),
            )
            .await
            .map_err(Error::Host)?;
        serde_json::to_string(&Envelope {
            version: METADATA_VERSION,
            nonce: STANDARD.encode(nonce),
            ciphertext: STANDARD.encode(sealed.to_vec()),
        })
        .map_err(|_| format("Invalid sync payload."))
    }

    pub async fn decrypt_metadata(
        &self,
        envelope: &str,
        context: &Context<'_>,
    ) -> Result<Metadata, Error<C::Error>> {
        let (nonce, ciphertext) = parse_envelope(envelope)?;
        let key = self.key(&self.metadata, METADATA_USAGE).await?;
        let plaintext = self
            .crypto
            .open(
                &key,
                &nonce,
                &metadata_aad(context),
                &C::Bytes::from_vec(ciphertext),
                0,
            )
            .await
            .map_err(Error::Host)?;
        parse_metadata(&String::from_utf8_lossy(&plaintext.to_vec()))
    }

    /// Moves metadata to another entry context without exposing it to the host.
    pub async fn rebind_metadata(
        &self,
        envelope: &str,
        from: &Context<'_>,
        to: &Context<'_>,
    ) -> Result<String, Error<C::Error>> {
        let metadata = self.decrypt_metadata(envelope, from).await?;
        self.encrypt_metadata(&metadata, to).await
    }

    fn nonce(&self) -> Result<[u8; NONCE_BYTES], Error<C::Error>> {
        let mut nonce = [0; NONCE_BYTES];
        self.crypto.random(&mut nonce).map_err(Error::Host)?;
        Ok(nonce)
    }

    async fn key(
        &self,
        slot: &RefCell<Option<C::Key>>,
        usage: &str,
    ) -> Result<C::Key, Error<C::Error>> {
        let cached = slot.borrow().clone();
        if let Some(key) = cached {
            return Ok(key);
        }
        let key = self
            .crypto
            .derive_aes_key(&self.secret, usage)
            .await
            .map_err(Error::Host)?;
        *slot.borrow_mut() = Some(key.clone());
        Ok(key)
    }
}

#[derive(Serialize)]
struct Envelope {
    version: u8,
    nonce: String,
    ciphertext: String,
}

fn metadata_aad(context: &Context<'_>) -> Vec<u8> {
    let op = match context.op {
        Operation::Upsert => "upsert",
        Operation::Delete => "delete",
    };
    [
        "synch.sync-metadata",
        &format!("v{METADATA_VERSION}"),
        context.entry_id,
        &context.revision.to_string(),
        op,
        context.blob_id.unwrap_or(""),
    ]
    .join("\n")
    .into_bytes()
}

/// Matches `atob`, which earlier clients used: ASCII whitespace is ignored and
/// padding is optional.
fn decode_base64<E>(value: &str) -> Result<Vec<u8>, Error<E>> {
    const FORGIVING: GeneralPurpose = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let compact: String = value
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\x0c' | '\r' | ' '))
        .collect();
    FORGIVING
        .decode(compact)
        .map_err(|_| format("Encrypted sync payload is not valid Base64."))
}

fn parse_envelope<E>(value: &str) -> Result<([u8; NONCE_BYTES], Vec<u8>), Error<E>> {
    let parsed: Value = serde_json::from_str(value)
        .map_err(|_| format("Encrypted sync payload is not valid JSON."))?;
    let record = match &parsed {
        Value::Object(record) => Some(record),
        Value::Array(_) => None,
        _ => return Err(format("Encrypted sync payload must decode to an object.")),
    };
    let field = |name| record.and_then(|record| record.get(name));
    match field("version") {
        Some(Value::Number(version)) if version.as_f64() == Some(METADATA_VERSION.into()) => {}
        version => {
            let shown = match version {
                Some(Value::Number(n)) => n.to_string(),
                Some(Value::String(s)) => s.clone(),
                Some(Value::Bool(b)) => b.to_string(),
                _ => "unknown".into(),
            };
            return Err(format(format!(
                "Unsupported sync payload version: {shown}."
            )));
        }
    }
    let text = |name, missing: &str| match field(name) {
        Some(Value::String(text)) if !trim_js(text).is_empty() => Ok(text.as_str()),
        _ => Err(format(missing)),
    };
    let nonce = text("nonce", "Encrypted sync payload is missing a nonce.")?;
    let ciphertext = text(
        "ciphertext",
        "Encrypted sync payload is missing ciphertext.",
    )?;
    let nonce = decode_base64(nonce)?
        .try_into()
        .map_err(|_| format("Encrypted sync payload has an invalid nonce."))?;
    Ok((nonce, decode_base64(ciphertext)?))
}

fn parse_metadata<E>(value: &str) -> Result<Metadata, Error<E>> {
    let missing_path = || format("Sync metadata is missing a file path.");
    let parsed: Value =
        serde_json::from_str(value).map_err(|_| format("Sync metadata is not valid JSON."))?;
    let record = match parsed {
        Value::Object(record) => record,
        Value::Array(_) => return Err(missing_path()),
        _ => return Err(format("Sync metadata must decode to an object.")),
    };
    let path = match record.get("path") {
        Some(Value::String(path)) if !trim_js(path).is_empty() => path.clone(),
        _ => return Err(missing_path()),
    };
    let hash = match record.get("hash") {
        None => return Err(format("Sync metadata is missing a hash.")),
        Some(Value::Null) => None,
        Some(Value::String(hash)) if !trim_js(hash).is_empty() => Some(trim_js(hash).to_owned()),
        Some(_) => {
            return Err(format(
                "Sync metadata hash must be a non-empty string or null.",
            ));
        }
    };
    Ok(Metadata { path, hash })
}

#[cfg(test)]
mod tests;

//! Sync envelope formats. Each format derives its own key from the vault key
//! and binds the ciphertext to its location with authenticated data. See
//! `packages/sync-runtime/tests/fixtures/README.md` for the wire layout.

use std::cell::{OnceCell, RefCell};

use base64::{
    Engine,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig, general_purpose::STANDARD},
};
use serde::Serialize;
use serde_json::Value;
use sync_platform::{AES_GCM_NONCE_BYTES as NONCE_BYTES, AES_GCM_TAG_BYTES, Bytes, Crypto};

use crate::{Operation, mutation::Context, mutation::Metadata};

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
const BLOB_VERSION: u8 = 2;
pub const METADATA_USAGE: &str = "sync-metadata:v1";
pub const BLOB_USAGE: &str = "sync-blob:v2";
const BLOB_MAGIC: &[u8; 4] = b"SYNB";
const BLOB_VERSION_OFFSET: usize = BLOB_MAGIC.len();
const BLOB_NONCE_OFFSET: usize = BLOB_VERSION_OFFSET + 1;
pub const BLOB_HEADER_BYTES: usize = BLOB_NONCE_OFFSET + NONCE_BYTES;

/// Exact size of a v2 blob envelope, including its authentication tag.
pub fn encrypted_blob_size(plaintext: usize) -> usize {
    BLOB_HEADER_BYTES + plaintext + AES_GCM_TAG_BYTES
}

#[derive(Debug, PartialEq)]
pub enum Error<E> {
    Host(E),
    Format(String),
}

fn format<E>(message: impl Into<String>) -> Error<E> {
    Error::Format(message.into())
}

/// Framing for a v2 blob. A host that streams the encryption writes
/// `header`, then the AES-256-GCM ciphertext and tag for `aad`.
pub struct BlobFrame {
    pub header: [u8; BLOB_HEADER_BYTES],
    pub aad: Vec<u8>,
}

impl BlobFrame {
    pub fn new(nonce: [u8; NONCE_BYTES], blob_id: &str) -> Self {
        let mut header = [0; BLOB_HEADER_BYTES];
        header[..BLOB_VERSION_OFFSET].copy_from_slice(BLOB_MAGIC);
        header[BLOB_VERSION_OFFSET] = BLOB_VERSION;
        header[BLOB_NONCE_OFFSET..].copy_from_slice(&nonce);
        Self {
            header,
            aad: blob_aad(blob_id),
        }
    }
    pub fn nonce(&self) -> [u8; NONCE_BYTES] {
        nonce(&self.header[BLOB_NONCE_OFFSET..])
    }
}

fn nonce(bytes: &[u8]) -> [u8; NONCE_BYTES] {
    bytes.try_into().expect("nonce slice")
}

/// Encrypts and decrypts sync payloads for one vault key. Derived keys are
/// cached for the lifetime of the value.
pub struct Cipher<C: Crypto> {
    crypto: C,
    secret: C::Secret,
    metadata: RefCell<Option<C::Key>>,
    blob: RefCell<Option<C::Key>>,
}

/// A platform that can hash and seal a file in one pass without buffering plaintext.
#[allow(async_fn_in_trait)]
pub trait StreamCrypto: Crypto {
    type Reader;
    async fn seal_file(
        &self,
        secret: &Self::Secret,
        reader: &Self::Reader,
        path: &str,
        size: f64,
        frame: BlobFrame,
    ) -> Result<(String, Self::Bytes), Self::Error>;
}

impl<C: StreamCrypto> Cipher<C> {
    pub async fn encrypt_file(
        &self,
        reader: &C::Reader,
        path: &str,
        size: f64,
        blob_id: &str,
    ) -> Result<(String, C::Bytes), Error<C::Error>> {
        let frame = self.blob_frame(blob_id)?;
        self.crypto
            .seal_file(&self.secret, reader, path, size, frame)
            .await
            .map_err(Error::Host)
    }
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

    pub async fn encrypt_blob(
        &self,
        plaintext: &C::Bytes,
        blob_id: &str,
    ) -> Result<C::Bytes, Error<C::Error>> {
        let key = self.key(&self.blob, BLOB_USAGE).await?;
        let frame = self.blob_frame(blob_id)?;
        let sealed = self
            .crypto
            .seal(&key, &frame.nonce(), &frame.aad, &frame.header, plaintext)
            .await
            .map_err(Error::Host)?;
        if sealed.len() != encrypted_blob_size(plaintext.len()) {
            return Err(format("Unexpected encrypted blob length."));
        }
        Ok(sealed)
    }

    pub async fn decrypt_blob(
        &self,
        envelope: &C::Bytes,
        blob_id: &str,
    ) -> Result<C::Bytes, Error<C::Error>> {
        if envelope.len() < encrypted_blob_size(0) {
            return Err(format("Encrypted sync blob v2 payload is too short."));
        }
        let mut header = [0; BLOB_HEADER_BYTES];
        envelope.read(0, &mut header);
        if &header[..BLOB_VERSION_OFFSET] != BLOB_MAGIC {
            return Err(format(
                "Encrypted sync blob v2 payload has an invalid magic header.",
            ));
        }
        let version = header[BLOB_VERSION_OFFSET];
        if version != BLOB_VERSION {
            return Err(format(format!(
                "Unsupported sync blob binary envelope version: {version}."
            )));
        }
        let key = self.key(&self.blob, BLOB_USAGE).await?;
        self.crypto
            .open(
                &key,
                &nonce(&header[BLOB_NONCE_OFFSET..]),
                &blob_aad(blob_id),
                envelope,
                BLOB_HEADER_BYTES,
            )
            .await
            .map_err(Error::Host)
    }

    /// Framing with a fresh nonce for hosts that stream file encryption.
    fn blob_frame(&self, blob_id: &str) -> Result<BlobFrame, Error<C::Error>> {
        Ok(BlobFrame::new(self.nonce()?, blob_id))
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

fn blob_aad(blob_id: &str) -> Vec<u8> {
    ["synch.sync-blob", &format!("v{BLOB_VERSION}"), blob_id]
        .join("\n")
        .into_bytes()
}

/// JavaScript `String.prototype.trim`, which earlier clients used.
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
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
        Some(Value::String(text)) if !js_trim(text).is_empty() => Ok(text.as_str()),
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
        Some(Value::String(path)) if !js_trim(path).is_empty() => path.clone(),
        _ => return Err(missing_path()),
    };
    let hash = match record.get("hash") {
        None => return Err(format("Sync metadata is missing a hash.")),
        Some(Value::Null) => None,
        Some(Value::String(hash)) if !js_trim(hash).is_empty() => Some(js_trim(hash).to_owned()),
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

//! The whole-file v2 envelope. Its exact header, key usage and AAD also
//! apply to ciphertext retained in merge bases and recovery journals.
use super::{Cipher, Error, NONCE_BYTES, format};
use sync_platform::{AES_GCM_TAG_BYTES, Bytes, Crypto};

const BLOB_VERSION: u8 = 2;
const BLOB_USAGE: &str = "sync-blob:v2";
const BLOB_MAGIC: &[u8; 4] = b"SYNB";
const BLOB_VERSION_OFFSET: usize = BLOB_MAGIC.len();
const BLOB_NONCE_OFFSET: usize = BLOB_VERSION_OFFSET + 1;
pub const BLOB_HEADER_BYTES: usize = BLOB_NONCE_OFFSET + NONCE_BYTES;

/// Exact size of a v2 blob envelope, including its authentication tag.
pub fn encrypted_blob_size(plaintext: usize) -> usize {
    BLOB_HEADER_BYTES + plaintext + AES_GCM_TAG_BYTES
}

/// Authenticated header and associated data for a v2 blob.
struct BlobFrame {
    header: [u8; BLOB_HEADER_BYTES],
    aad: Vec<u8>,
}

impl BlobFrame {
    fn new(nonce: [u8; NONCE_BYTES], blob_id: &str) -> Self {
        let mut header = [0; BLOB_HEADER_BYTES];
        header[..BLOB_VERSION_OFFSET].copy_from_slice(BLOB_MAGIC);
        header[BLOB_VERSION_OFFSET] = BLOB_VERSION;
        header[BLOB_NONCE_OFFSET..].copy_from_slice(&nonce);
        Self {
            header,
            aad: blob_aad(blob_id),
        }
    }
    fn nonce(&self) -> [u8; NONCE_BYTES] {
        nonce(&self.header[BLOB_NONCE_OFFSET..])
    }
}

fn nonce(bytes: &[u8]) -> [u8; NONCE_BYTES] {
    bytes.try_into().expect("nonce slice")
}

fn blob_aad(blob_id: &str) -> Vec<u8> {
    ["synch.sync-blob", &format!("v{BLOB_VERSION}"), blob_id]
        .join("\n")
        .into_bytes()
}

impl<C: Crypto> Cipher<C> {
    pub async fn encrypt_blob(
        &self,
        plaintext: &C::Bytes,
        blob_id: &str,
    ) -> Result<C::Bytes, Error<C::Error>> {
        let key = self.key(&self.blob, BLOB_USAGE).await?;
        let frame = BlobFrame::new(self.nonce()?, blob_id);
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
        let nonce = parse_header(&header)?;
        let key = self.key(&self.blob, BLOB_USAGE).await?;
        self.crypto
            .open(
                &key,
                &nonce,
                &blob_aad(blob_id),
                envelope,
                BLOB_HEADER_BYTES,
            )
            .await
            .map_err(Error::Host)
    }
}

#[cfg(test)]
#[test]
fn blob_frames_bind_the_blob_id() {
    let frame = BlobFrame::new([7; NONCE_BYTES], "blob-1");
    assert_eq!(&frame.header[..5], b"SYNB\x02");
    assert_eq!(frame.nonce(), [7; NONCE_BYTES]);
    assert_eq!(frame.aad, b"synch.sync-blob\nv2\nblob-1");
    assert_eq!(encrypted_blob_size(3), 36);
}

fn parse_header<E>(header: &[u8; BLOB_HEADER_BYTES]) -> Result<[u8; NONCE_BYTES], Error<E>> {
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
    Ok(nonce(&header[BLOB_NONCE_OFFSET..]))
}

impl<C: sync_platform::StreamingCrypto> Cipher<C> {
    pub fn start_blob_open(
        &self,
        header: &[u8; BLOB_HEADER_BYTES],
        blob_id: &str,
    ) -> Result<C::Opener, Error<C::Error>> {
        let nonce = parse_header(header)?;
        self.crypto
            .start_open(&self.secret, BLOB_USAGE, &nonce, &blob_aad(blob_id))
            .map_err(Error::Host)
    }
}

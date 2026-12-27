//! Per-object keys and authenticated envelopes for v3. Blob v2 and envelope
//! v1 readers deliberately have no fallback into this format or vice versa.
use super::{Cipher, Error, NONCE_BYTES, STANDARD, format};
use crate::{
    Operation,
    v3::{
        Block, FileDigest, Id, KeyVersion, MAX_BLOCK, MAX_INDEX_CIPHER, Manifest, Members,
        Metadata, OVERHEAD, Page, Revision, decode, encode,
    },
};
use base64::Engine;
use minicbor::bytes::ByteArray;
use serde::{Deserialize, Serialize};
use sync_platform::{AES_GCM_TAG_BYTES, Bytes, Crypto};

const METADATA_VERSION: u8 = 2;
const MAX_METADATA: usize = 8 * 1024;
const HEADER: usize = OVERHEAD - AES_GCM_TAG_BYTES;
const FORMAT: u8 = 3;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Envelope {
    version: u8,
    key_version: KeyVersion,
    nonce: String,
    ciphertext: String,
}

/// The exact public fields authenticated by the metadata envelope.
/// Only sealing or authenticating the exact wire revision can construct this pair.
pub struct SealedRevision {
    revision: Revision,
    wire: String,
}

impl SealedRevision {
    pub fn revision(&self) -> Revision {
        self.revision
    }

    pub fn wire(&self) -> &str {
        &self.wire
    }
}

/// Only the key selector is available before authentication.
pub struct EncryptedRevision {
    key_version: KeyVersion,
    nonce: [u8; NONCE_BYTES],
    ciphertext: Vec<u8>,
}

impl EncryptedRevision {
    pub fn parse(wire: &str) -> Result<Self, &'static str> {
        if wire.len() > MAX_METADATA {
            return Err("Metadata envelope too large");
        }
        // Serde structs also accept positional arrays. Only a named JSON
        // object is a v3 envelope. Keep serde's duplicate-field checks.
        if !wire.trim_start().starts_with('{') {
            return Err("Invalid v3 envelope");
        }
        let env: Envelope = serde_json::from_str(wire).map_err(|_| "Invalid v3 envelope")?;
        if env.version != METADATA_VERSION {
            return Err("Unsupported metadata envelope version");
        }
        let nonce = STANDARD
            .decode(env.nonce)
            .ok()
            .and_then(|v| v.try_into().ok())
            .ok_or("Invalid metadata nonce")?;
        let ciphertext = STANDARD
            .decode(env.ciphertext)
            .map_err(|_| "Invalid metadata ciphertext")?;
        if ciphertext.len() < AES_GCM_TAG_BYTES {
            return Err("Truncated metadata ciphertext");
        }
        Ok(Self {
            key_version: env.key_version,
            nonce,
            ciphertext,
        })
    }

    pub fn key_version(&self) -> KeyVersion {
        self.key_version
    }
}

/// Authenticated parent and identity. Decoded, unverified descriptors
/// cannot be used to open pages. The root ID also reserves its role
/// against collisions with block IDs in indirect children.
pub struct OpenedManifest {
    vault: Id,
    id: Id,
    manifest: Manifest,
}

impl OpenedManifest {
    pub fn id(&self) -> Id {
        self.id
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }
}

/// One selected vault key. The caller resolves the authenticated content
/// version independently of the metadata version after a rename or restore.
pub struct VaultCipher<'a, C: Crypto> {
    cipher: &'a Cipher<C>,
    vault: Id,
    version: KeyVersion,
}

impl<C: Crypto> Cipher<C> {
    pub fn v3(&self, vault: Id, version: KeyVersion) -> VaultCipher<'_, C> {
        VaultCipher {
            cipher: self,
            vault,
            version,
        }
    }
}

#[derive(Clone, Copy)]
enum Role {
    Block,
    Manifest,
    Page,
}

impl Role {
    fn name(self) -> &'static str {
        match self {
            Self::Block => "block",
            Self::Manifest => "manifest",
            Self::Page => "page",
        }
    }

    fn prefix(self) -> [u8; 4] {
        match self {
            Self::Block => *b"S3B\x01",
            Self::Manifest => *b"S3M\x01",
            Self::Page => *b"S3P\x01",
        }
    }

    fn limit(self) -> usize {
        match self {
            Self::Block => MAX_BLOCK,
            _ => MAX_INDEX_CIPHER - OVERHEAD,
        }
    }
}

impl<C: Crypto> VaultCipher<'_, C> {
    async fn derive(&self, role: &str, id: Id) -> Result<C::Key, Error<C::Error>> {
        let info = format!("synch:v3:{role}:{}:{}:{id}", self.vault, self.version);
        self.cipher
            .crypto
            .derive_aes_key(&self.cipher.secret, &info)
            .await
            .map_err(Error::Host)
    }

    fn revision_aad(&self, r: Revision) -> Vec<u8> {
        let op = match r.op {
            Operation::Upsert => "upsert",
            Operation::Delete => "delete",
        };
        encode((
            FORMAT,
            "revision",
            METADATA_VERSION,
            self.vault.cbor(),
            r.entry_id.cbor(),
            r.revision,
            op,
            self.version.get(),
            r.content_ref.map(|c| c.root_kind()),
            r.content_ref.map(|c| c.root_id().cbor()),
        ))
    }

    pub async fn seal_for_commit(
        &self,
        revision: Revision,
        metadata: &Metadata,
    ) -> Result<SealedRevision, Error<C::Error>> {
        let wire = self.seal_revision(revision, metadata).await?;
        Ok(SealedRevision { revision, wire })
    }

    pub async fn seal_revision(
        &self,
        revision: Revision,
        metadata: &Metadata,
    ) -> Result<String, Error<C::Error>> {
        metadata.validate(revision).map_err(format)?;
        if metadata.path.len() > MAX_METADATA {
            return Err(format("Metadata path too long"));
        }
        let plain = encode((
            metadata.path.as_str(),
            metadata.content_key_version.map(KeyVersion::get),
            metadata.length,
            metadata.sha256.map(ByteArray::from),
        ));
        let expected_length = plain.len() + AES_GCM_TAG_BYTES;
        let key = self.derive("revision", revision.entry_id).await?;
        let nonce = self.cipher.nonce()?;
        let sealed = self
            .cipher
            .crypto
            .seal(
                &key,
                &nonce,
                &self.revision_aad(revision),
                &[],
                &C::Bytes::from_vec(plain),
            )
            .await
            .map_err(Error::Host)?;
        if sealed.len() != expected_length {
            return Err(format("Wrong metadata ciphertext length"));
        }
        let wire = serde_json::to_string(&Envelope {
            version: METADATA_VERSION,
            key_version: self.version,
            nonce: STANDARD.encode(nonce),
            ciphertext: STANDARD.encode(sealed.to_vec()),
        })
        .map_err(|_| format("Invalid v3 envelope"))?;
        if wire.len() > MAX_METADATA {
            return Err(format("Metadata envelope too large"));
        }
        Ok(wire)
    }

    /// Recover the exact journaled wire bytes for receipt replay. Never
    /// reseal a mutation while its outcome may be unknown.
    pub async fn reopen_for_commit(
        &self,
        revision: Revision,
        wire: &str,
    ) -> Result<(SealedRevision, Metadata), Error<C::Error>> {
        let envelope = EncryptedRevision::parse(wire).map_err(format)?;
        let metadata = self.open_revision(revision, &envelope).await?;
        Ok((
            SealedRevision {
                revision,
                wire: wire.to_owned(),
            },
            metadata,
        ))
    }

    pub async fn open_revision(
        &self,
        revision: Revision,
        envelope: &EncryptedRevision,
    ) -> Result<Metadata, Error<C::Error>> {
        revision.validate().map_err(format)?;
        if envelope.key_version != self.version {
            return Err(format("Wrong metadata key version"));
        }
        let key = self.derive("revision", revision.entry_id).await?;
        let plain = self
            .cipher
            .crypto
            .open(
                &key,
                &envelope.nonce,
                &self.revision_aad(revision),
                &C::Bytes::from_vec(envelope.ciphertext.clone()),
                0,
            )
            .await
            .map_err(Error::Host)?
            .to_vec();
        type Fields<'a> = (&'a str, Option<u32>, Option<u64>, Option<ByteArray<32>>);
        let (path, version, length, digest): Fields = decode(&plain).map_err(format)?;
        let metadata = Metadata {
            path: path.into(),
            content_key_version: version
                .map(|v| KeyVersion::new(v).ok_or_else(|| format("Invalid content key version")))
                .transpose()?,
            length,
            sha256: digest.map(Into::into),
        };
        metadata.validate(revision).map_err(format)?;
        Ok(metadata)
    }

    fn object_aad(&self, role: Role, id: Id, length: usize) -> Vec<u8> {
        let base = (
            FORMAT,
            role.name(),
            ByteArray::from(role.prefix()),
            self.vault.cbor(),
            self.version.get(),
            id.cbor(),
        );
        match role {
            Role::Block => encode((base, length as u64, 0u8)),
            _ => encode(base),
        }
    }

    async fn seal(
        &self,
        role: Role,
        id: Id,
        plain: &C::Bytes,
    ) -> Result<C::Bytes, Error<C::Error>> {
        if plain.len() > role.limit() {
            return Err(format("Oversized v3 object"));
        }
        let key = self.derive(role.name(), id).await?;
        let nonce = self.cipher.nonce()?;
        let mut header = [0; HEADER];
        header[..4].copy_from_slice(&role.prefix());
        header[4..].copy_from_slice(&nonce);
        let aad = self.object_aad(role, id, plain.len());
        let sealed = self
            .cipher
            .crypto
            .seal(&key, &nonce, &aad, &header, plain)
            .await
            .map_err(Error::Host)?;
        if sealed.len() != plain.len() + OVERHEAD {
            return Err(format("Wrong v3 ciphertext length"));
        }
        Ok(sealed)
    }

    async fn open(
        &self,
        role: Role,
        id: Id,
        sealed: &C::Bytes,
    ) -> Result<C::Bytes, Error<C::Error>> {
        if !(OVERHEAD..=role.limit() + OVERHEAD).contains(&sealed.len()) {
            return Err(format("Invalid v3 object length"));
        }
        let mut header = [0; HEADER];
        sealed.read(0, &mut header);
        if header[..4] != role.prefix() {
            return Err(format("Unexpected v3 object header"));
        }
        let nonce = header[4..].try_into().expect("fixed nonce");
        let key = self.derive(role.name(), id).await?;
        let aad = self.object_aad(role, id, sealed.len() - OVERHEAD);
        self.cipher
            .crypto
            .open(&key, &nonce, &aad, sealed, HEADER)
            .await
            .map_err(Error::Host)
    }

    /// Supply a freshly assigned ID only. Retries retain the original bytes.
    pub async fn seal_block(
        &self,
        block: Block,
        plain: &C::Bytes,
    ) -> Result<C::Bytes, Error<C::Error>> {
        // Stale local bytes must stop the upload before encryption. Only
        // the read side is checking bytes from a remote encrypted block.
        if let Some(hash) = plain.snapshot_sha256() {
            if plain.len() > MAX_BLOCK
                || plain.len() != block.length as usize
                || hash != block.sha256
            {
                return Err(Error::UploadSourceChanged);
            }
        } else {
            verify_block(block, plain, || Error::UploadSourceChanged)?;
        }
        self.seal(Role::Block, block.id, plain).await
    }

    pub async fn open_block(
        &self,
        block: Block,
        sealed: &C::Bytes,
    ) -> Result<C::Bytes, Error<C::Error>> {
        if block.length as usize > MAX_BLOCK || sealed.len() != block.length as usize + OVERHEAD {
            return Err(format("Unexpected v3 block length"));
        }
        let plain = self.open(Role::Block, block.id, sealed).await?;
        verify_block(block, &plain, || format("Wrong block digest"))?;
        Ok(plain)
    }

    fn check_manifest(&self, id: Id, manifest: &Manifest) -> Result<(), Error<C::Error>> {
        let recursive = match manifest.members() {
            Members::Blocks(blocks) => blocks.iter().any(|b| b.id == id),
            Members::Pages(pages) => pages.iter().any(|p| p.id == id),
        };
        if recursive || manifest.key_version() != self.version {
            return Err(format("Invalid manifest reference or key version"));
        }
        Ok(())
    }

    pub async fn seal_manifest(
        &self,
        id: Id,
        manifest: &Manifest,
    ) -> Result<C::Bytes, Error<C::Error>> {
        self.check_manifest(id, manifest)?;
        self.seal(Role::Manifest, id, &C::Bytes::from_vec(manifest.encode()))
            .await
    }

    pub async fn open_manifest(
        &self,
        id: Id,
        file: FileDigest,
        sealed: &C::Bytes,
    ) -> Result<OpenedManifest, Error<C::Error>> {
        let bytes = self.open(Role::Manifest, id, sealed).await?;
        let manifest = Manifest::decode(&bytes.to_vec()).map_err(format)?;
        self.check_manifest(id, &manifest)?;
        if manifest.file() != file {
            return Err(format("Manifest and revision disagree"));
        }
        Ok(OpenedManifest {
            vault: self.vault,
            id,
            manifest,
        })
    }

    pub async fn seal_page(&self, id: Id, page: &Page) -> Result<C::Bytes, Error<C::Error>> {
        if page.records().iter().any(|record| record.id == id) {
            return Err(format("Page cannot contain itself"));
        }
        self.seal(Role::Page, id, &C::Bytes::from_vec(page.encode()))
            .await
    }

    pub async fn open_page(
        &self,
        root: &OpenedManifest,
        index: usize,
        sealed: &C::Bytes,
    ) -> Result<Page, Error<C::Error>> {
        let manifest = root.manifest();
        if root.vault != self.vault || manifest.key_version() != self.version {
            return Err(format("Wrong page vault or key version"));
        }
        let id = manifest.descriptor(index).map_err(format)?.id;
        let bytes = self.open(Role::Page, id, sealed).await?;
        let page = Page::decode(&bytes.to_vec()).map_err(format)?;
        if page.records().iter().any(|record| record.id == root.id()) {
            return Err(format("Block and root IDs must be distinct"));
        }
        manifest.check_page(index, &page).map_err(format)?;
        Ok(page)
    }
}

// WebCrypto owns the buffer on Wasm. Never copy a full attachment into
// linear memory just to verify the authenticated length and SHA-256.
fn verify_block<E>(
    block: Block,
    plain: &impl Bytes,
    digest_mismatch: impl FnOnce() -> Error<E>,
) -> Result<(), Error<E>> {
    if plain.len() > MAX_BLOCK || plain.len() != block.length as usize {
        return Err(format("Wrong block length"));
    }
    if FileDigest::from_buffer(plain).sha256 != block.sha256 {
        return Err(digest_mismatch());
    }
    Ok(())
}

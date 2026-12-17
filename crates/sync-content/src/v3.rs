//! Shared v3 formats. No transport or filesystem access. All size checks use
//! logical plaintext lengths, except the explicit ciphertext limits.
use crate::{ContentRef, Operation};
use minicbor::{Decode, Encode, bytes::ByteArray};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest as _, Sha256};
use std::{fmt, num::NonZeroU32, str::FromStr};
use sync_platform::MAX_SAFE_INTEGER;
use uuid::Uuid;

pub mod manifest;
pub mod partition;
pub mod plan;

pub use crate::crypto::v3::{EncryptedRevision, OpenedManifest, SealedRevision, VaultCipher};
pub use manifest::{Block, Manifest, Members, Page, PageDescriptor};

pub type KeyVersion = NonZeroU32;
pub type Digest = [u8; 32];

pub const MIN_BLOCK: usize = 1 << 20;
pub const TARGET_BLOCK: usize = 4 << 20;
pub const MAX_BLOCK: usize = 8 << 20;
pub const MAX_INLINE: usize = 256;
pub const PAGE_SIZE: usize = 1024;
pub const MAX_PAGES: usize = 1024;
pub const MAX_BLOCKS: usize = MAX_PAGES * PAGE_SIZE;
pub const MAX_FILE: u64 = MAX_BLOCKS as u64 * MAX_BLOCK as u64;
pub const MAX_INDEX_CIPHER: usize = 128 * 1024;
pub const OVERHEAD: usize =
    4 + sync_platform::AES_GCM_NONCE_BYTES + sync_platform::AES_GCM_TAG_BYTES;
pub const PARTITION_VERSION: u8 = 1;

/// UUID bytes in network order. Enforce the same canonical spelling and
/// variant/version as the server, including the two reserved sentinel UUIDs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Id(Uuid);

impl Id {
    pub fn from_bytes(bytes: [u8; 16]) -> Result<Self, &'static str> {
        let uuid = Uuid::from_bytes(bytes);
        if uuid.is_nil()
            || uuid.is_max()
            || ((1..=8).contains(&uuid.get_version_num()) && bytes[8] & 0xc0 == 0x80)
        {
            Ok(Self(uuid))
        } else {
            Err("Invalid v3 UUID")
        }
    }

    pub fn bytes(self) -> [u8; 16] {
        self.0.into_bytes()
    }

    pub(crate) fn cbor(self) -> ByteArray<16> {
        self.bytes().into()
    }
}

impl FromStr for Id {
    type Err = &'static str;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let uuid = Uuid::parse_str(value).map_err(|_| "Invalid v3 UUID")?;
        if uuid.hyphenated().encode_lower(&mut Uuid::encode_buffer()) != value {
            return Err("Noncanonical v3 UUID");
        }
        Self::from_bytes(uuid.into_bytes())
    }
}

impl fmt::Display for Id {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl Serialize for Id {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Id {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FileDigest {
    pub length: u64,
    pub sha256: Digest,
}

impl FileDigest {
    pub fn from_buffer(bytes: &impl sync_platform::Bytes) -> Self {
        let mut hash = Sha256::new();
        let mut scratch = [0u8; 16 * 1024];
        for offset in (0..bytes.len()).step_by(scratch.len()) {
            let n = scratch.len().min(bytes.len() - offset);
            bytes.read(offset, &mut scratch[..n]);
            hash.update(&scratch[..n]);
        }
        Self {
            length: bytes.len() as u64,
            sha256: hash.finalize().into(),
        }
    }

    pub fn of(bytes: &[u8]) -> Self {
        Self {
            length: bytes.len() as u64,
            sha256: Sha256::digest(bytes).into(),
        }
    }
}

/// The untrusted, public part of a revision. Its fields are authenticated
/// together, even for a metadata-only rename or restore.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Revision {
    pub entry_id: Id,
    pub revision: u64,
    pub op: Operation,
    pub content_ref: Option<ContentRef<Id>>,
}

impl Revision {
    pub(crate) fn validate(self) -> Result<(), &'static str> {
        if !(1..=MAX_SAFE_INTEGER).contains(&self.revision)
            || (self.op == Operation::Delete) != self.content_ref.is_none()
        {
            return Err("Invalid v3 revision");
        }
        Ok(())
    }
}

/// Only a live legacy reference may have an unknown length or digest.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Metadata {
    pub path: String,
    pub content_key_version: Option<KeyVersion>,
    pub length: Option<u64>,
    pub sha256: Option<Digest>,
}

impl Metadata {
    pub fn file(&self) -> Option<FileDigest> {
        Some(FileDigest {
            length: self.length?,
            sha256: self.sha256?,
        })
    }

    pub(crate) fn validate(&self, revision: Revision) -> Result<(), &'static str> {
        revision.validate()?;
        if crate::crypto::js_trim(&self.path).is_empty() || self.path.contains('\0') {
            return Err("Invalid v3 path");
        }
        validate_content(
            revision.content_ref,
            self.content_key_version,
            self.length,
            self.sha256.is_some(),
        )
    }
}

/// Shared by encrypted revision validation and the local persistence adapters.
pub fn validate_content(
    reference: Option<ContentRef<Id>>,
    version: Option<KeyVersion>,
    length: Option<u64>,
    has_digest: bool,
) -> Result<(), &'static str> {
    let valid = match reference {
        None => version.is_none() && length.is_none() && !has_digest,
        Some(ContentRef::WholeV2(_)) => {
            version.is_some() && length.is_none_or(|n| n <= MAX_SAFE_INTEGER)
        }
        Some(ContentRef::Block(_)) => {
            version.is_some() && has_digest && length.is_some_and(|n| n <= MAX_BLOCK as u64)
        }
        Some(ContentRef::Manifest(_)) => {
            version.is_some()
                && has_digest
                && length.is_some_and(|n| n > MIN_BLOCK as u64 && n <= MAX_FILE)
        }
    };
    valid.then_some(()).ok_or("Invalid v3 revision content")
}

// Only fixed tuples of unsigned integers, text, byte strings and nulls.
// Re-encoding rejects non-minimal integers, indefinite lengths and suffixes.
pub(crate) fn encode(value: impl Encode<()>) -> Vec<u8> {
    minicbor::to_vec(value).expect("encoding fixed CBOR values into Vec")
}

pub(crate) fn decode<'a, T: Decode<'a, ()> + Encode<()>>(
    bytes: &'a [u8],
) -> Result<T, &'static str> {
    let value: T = minicbor::decode(bytes).map_err(|_| "Invalid v3 CBOR")?;
    if encode(&value) != bytes {
        return Err("Noncanonical v3 CBOR");
    }
    Ok(value)
}

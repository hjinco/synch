mod transport;
pub use transport::Transport;
mod preview;
pub use preview::*;
mod restore;
mod service;
use crate::{
    Operation,
    mutation::Context,
    realtime::{Request, SyncProtocol},
};
pub use restore::*;
use serde::{Deserialize, Serialize};
pub use service::*;
use sync_content::v3::EncryptedRevision;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub entry_id: String,
    pub revision: u64,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub version_id: String,
    pub source_revision: u64,
    pub op: Operation,
    pub blob_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_ref: Option<sync_content::ContentRef<sync_content::v3::Id>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_cipher_bytes: Option<u64>,
    pub encrypted_metadata: String,
    #[serde(deserialize_with = "display_reason")]
    pub reason: String,
    pub captured_at: f64,
}

// Conversion is a server retention rule. List and preview consumers see
// the same label as any other automatic capture.
fn display_reason<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let reason = String::deserialize(d)?;
    Ok(if reason == "before_v3" {
        "auto".into()
    } else {
        reason
    })
}

impl Version {
    pub(crate) fn retained(
        &self,
        entry_id: sync_content::v3::Id,
    ) -> Result<crate::transport::v3::Remote, &'static str> {
        Ok(crate::transport::v3::Remote {
            entry_id,
            revision: self.source_revision,
            deleted: self.op != Operation::Upsert,
            content_ref: self
                .content_ref
                .ok_or("Missing retained content reference")?,
            root_cipher_bytes: self.root_cipher_bytes.ok_or("Unknown retained size")?,
            encrypted_metadata: self.encrypted_metadata.clone(),
            updated_at: self.captured_at,
        })
    }

    fn content_blob(&self) -> Option<&str> {
        self.blob_id
            .as_deref()
            .filter(|id| self.op == Operation::Upsert && !id.is_empty())
    }
    pub fn context<'a>(&'a self, id: &'a str) -> Context<'a> {
        Context {
            entry_id: id,
            revision: self.source_revision,
            op: self.op,
            blob_id: self.blob_id.as_deref(),
        }
    }
}

#[derive(Deserialize, Serialize, PartialOrd, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Cursor {
    pub captured_at: f64,
    pub version_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub entry_id: String,
    pub versions: Vec<Version>,
    pub has_more: bool,
    pub next_before: Option<Cursor>,
}

/// Capture once, before queuing local work. Reattaching the same store also
/// invalidates a request. A failed host call keeps its original error.
pub struct History<E> {
    store: crate::scheduler::StoreWatch,
    invalid: fn(&str) -> E,
}
impl<E> History<E> {
    pub(crate) fn new(store: crate::scheduler::StoreWatch, invalid: fn(&str) -> E) -> Self {
        Self { store, invalid }
    }
    fn changed(&self) -> E {
        (self.invalid)(crate::scheduler::SESSION_STORE_CHANGED)
    }
    fn check(&self) -> Result<(), E> {
        self.store.check(|| self.changed())
    }
    async fn during<T>(&self, work: impl Future<Output = Result<T, E>>) -> Result<T, E> {
        self.store
            .during(|| self.changed(), async || work.await)
            .await
    }
    async fn session<S: Sessions<Error = E>, T>(
        &self,
        io: &S,
        work: impl AsyncFnOnce(S::Session) -> Result<T, E>,
    ) -> Result<T, E> {
        self.during(io.with_session(work)).await
    }
}

pub trait Errors {
    type Error;
    fn invalid(message: &str) -> Self::Error;
}
impl<E> History<E> {
    async fn page<I: Transport<Error = E>>(
        &self,
        io: &I,
        id: &str,
        before: Option<&Cursor>,
        limit: u32,
    ) -> Result<Page, E> {
        let payload = serde_json::json!({"entryId":id,"before":before,"limit":limit});
        let mut page: Page = self
            .request(io, Request::Versions, &payload, I::decode)
            .await?;
        for version in &mut page.versions {
            if io.protocol()? == crate::realtime::SyncProtocol::V2 {
                // A v2 server may also project a whole root. Keep its v2 route.
                version.content_ref = None;
            } else if version.op == Operation::Upsert && version.content_ref.is_none() {
                return Err(I::invalid("Missing retained content reference"));
            }
        }
        if page.entry_id != id {
            return Err(I::invalid("Version history returned a different entry."));
        }
        if let (Some(previous), Some(next)) = (before, page.next_before.as_ref())
            && next >= previous
        {
            return Err(I::invalid(
                "Version history returned a cursor that did not advance.",
            ));
        }
        Ok(page)
    }

    async fn latest<I: Transport<Error = E>>(
        &self,
        io: &I,
        id: &str,
    ) -> Result<Option<Version>, E> {
        let mut before = None;
        loop {
            let page = self.page(io, id, before.as_ref(), 25).await?;
            if let Some(version) = page.versions.into_iter().find(|v| {
                v.op == Operation::Upsert && (v.content_ref.is_some() || v.content_blob().is_some())
            }) {
                return Ok(Some(version));
            }
            let Some(next) = page.next_before else {
                return Ok(None);
            };
            before = Some(next);
        }
    }
}

pub fn image_type(header: &[u8]) -> Option<&'static str> {
    if header.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if header.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if header.starts_with(b"RIFF") && header.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if header.get(4..12) == Some(b"ftypavif") {
        Some("image/avif")
    } else {
        None
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Active {
    entry_id: String,
    revision: u64,
    deleted: bool,
}
pub fn active(row: Option<Active>) -> Result<Entry, &'static str> {
    let row = row
        .filter(|r| !r.deleted)
        .ok_or("The active file is not synced.")?;
    Ok(Entry {
        entry_id: row.entry_id,
        revision: row.revision,
    })
}

pub fn listed(row: Option<Active>) -> Option<Entry> {
    active(row).ok().filter(|entry| entry.revision > 0)
}

#[derive(Deserialize)]
pub struct Metadata {
    pub path: String,
    pub hash: Option<String>,
}

#[allow(async_fn_in_trait)]
pub trait Reader {
    type Error;
    async fn decrypt(&self, cipher: &str, context: Context<'_>) -> Result<Metadata, Self::Error>;

    async fn deleted_path(
        &self,
        wire: &str,
        context: Context<'_>,
        _sealed: Option<&EncryptedRevision>,
    ) -> Result<String, Self::Error> {
        Ok(self.decrypt(wire, context).await?.path)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Deleted {
    entry_id: String,
    revision: u64,
    deleted_at: f64,
    encrypted_metadata: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedFile {
    entry_id: String,
    path: String,
    revision: u64,
    deleted_at: f64,
}

impl<E> History<E> {
    async fn deleted<I: Reader<Error = E>>(
        &self,
        io: &I,
        rows: Vec<Deleted>,
        protocol: SyncProtocol,
    ) -> Result<Vec<DeletedFile>, E> {
        let mut files = Vec::with_capacity(rows.len());
        for row in rows {
            // Only a well-formed v3 selector may defer a row. Legacy and
            // malformed envelopes still have to pass the legacy decoder.
            let sealed = match protocol {
                SyncProtocol::V2 => None,
                SyncProtocol::V3 => EncryptedRevision::parse(&row.encrypted_metadata).ok(),
            };
            if sealed
                .as_ref()
                .is_some_and(|s| s.key_version() != crate::VAULT_KEY_VERSION)
            {
                continue;
            }
            let path = self
                .during(io.deleted_path(
                    &row.encrypted_metadata,
                    Context {
                        entry_id: &row.entry_id,
                        revision: row.revision,
                        op: Operation::Delete,
                        blob_id: None,
                    },
                    sealed.as_ref(),
                ))
                .await?;
            files.push(DeletedFile {
                entry_id: row.entry_id,
                path,
                revision: row.revision,
                deleted_at: row.deleted_at,
            });
        }
        Ok(files)
    }
}

#[cfg(test)]
mod tests;

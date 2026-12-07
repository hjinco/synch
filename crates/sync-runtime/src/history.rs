mod restore;
mod service;
use crate::{Operation, mutation::Context};
pub use restore::*;
use serde::{Deserialize, Serialize};
pub use service::*;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub entry_id: String,
    pub revision: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub version_id: String,
    pub source_revision: u64,
    pub op: Operation,
    pub blob_id: Option<String>,
    pub encrypted_metadata: String,
    pub reason: String,
    pub captured_at: f64,
}

impl Version {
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

pub trait Errors {
    type Error;
    fn invalid(message: &str) -> Self::Error;
}
#[allow(async_fn_in_trait)]
pub trait Versions: Errors {
    async fn list(
        &self,
        id: &str,
        before: Option<&Cursor>,
        limit: u32,
    ) -> Result<Page, Self::Error>;
}

pub async fn page<I: Versions>(
    io: &I,
    id: &str,
    before: Option<&Cursor>,
    limit: u32,
) -> Result<Page, I::Error> {
    let page = io.list(id, before, limit).await?;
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

pub async fn latest<I: Versions>(io: &I, id: &str) -> Result<Option<Version>, I::Error> {
    let mut before = None;
    loop {
        let page = page(io, id, before.as_ref(), 25).await?;
        if let Some(version) = page
            .versions
            .into_iter()
            .find(|v| v.content_blob().is_some())
        {
            return Ok(Some(version));
        }
        let Some(next) = page.next_before else {
            return Ok(None);
        };
        before = Some(next);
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

pub async fn deleted<I: Reader>(io: &I, rows: Vec<Deleted>) -> Result<Vec<DeletedFile>, I::Error> {
    let mut files = Vec::with_capacity(rows.len());
    for row in rows {
        let metadata = io
            .decrypt(
                &row.encrypted_metadata,
                Context {
                    entry_id: &row.entry_id,
                    revision: row.revision,
                    op: Operation::Delete,
                    blob_id: None,
                },
            )
            .await?;
        files.push(DeletedFile {
            entry_id: row.entry_id,
            path: metadata.path,
            revision: row.revision,
            deleted_at: row.deleted_at,
        });
    }
    Ok(files)
}

#[derive(Serialize)]
#[serde(
    tag = "status",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Preview {
    Unavailable {
        path: String,
        reason: Option<String>,
        captured_at: Option<f64>,
        message: &'static str,
    },
    Download {
        path: String,
        reason: String,
        captured_at: f64,
        blob_id: String,
        hash: Option<String>,
    },
}

pub async fn preview<I: Reader>(
    io: &I,
    id: &str,
    version: Option<Version>,
    fallback: String,
) -> Result<Preview, I::Error> {
    if let Some(v) = &version
        && let Some(blob_id) = v.content_blob()
    {
        let metadata = io.decrypt(&v.encrypted_metadata, v.context(id)).await?;
        return Ok(Preview::Download {
            path: metadata.path,
            reason: v.reason.clone(),
            captured_at: v.captured_at,
            blob_id: blob_id.to_owned(),
            hash: metadata.hash,
        });
    }
    Ok(Preview::Unavailable {
        path: fallback,
        captured_at: version.as_ref().map(|v| v.captured_at),
        reason: version.map(|v| v.reason),
        message: "This version has no previewable content.",
    })
}

#[cfg(test)]
mod tests;

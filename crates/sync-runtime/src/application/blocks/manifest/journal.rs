//! One immutable record per declaration parent, then a small compare-and-swap
//! cursor. No plaintext file data or ciphertext cache entries are persisted.
//! The entry transaction owns the lifetime of all parts of a mutation.
use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use http::{Child, Intent};
use serde::{Deserialize, Serialize};

const CURSOR: &str = "cursor";
const ROOT: &str = "root";
// A full page of packed records, flags and up to 1024 distinct children.
const PART_LIMIT: usize = 384 * 1024;

#[derive(Serialize, Deserialize)]
pub(super) struct Parent {
    records: String,
    pub origins: Vec<Origin>,
    // Sorted in declaration order, with fixed 256-child boundaries.
    pub children: Vec<Child>,
}

impl Parent {
    pub fn new(records: Vec<u8>, origins: Vec<Origin>, children: Vec<Child>) -> Self {
        Self {
            records: STANDARD.encode(records),
            origins,
            children,
        }
    }

    fn decode<H: Host>(&self) -> Result<Vec<u8>, H::Error> {
        let bytes = STANDARD
            .decode(&self.records)
            .map_err(|_| H::invalid("Invalid plan encoding"))?;
        if bytes.len() > MAX_INDEX_CIPHER || self.children.len() > sync_content::v3::PAGE_SIZE {
            return Err(H::invalid("Oversized declaration parent"));
        }
        Ok(bytes)
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct Plan {
    pub root: Parent,
    pub pages: Vec<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Sent {
    pub id: Id,
    pub kind: http::ObjectKind,
    pub size: usize,
    pub checksum: [u8; 32],
}

#[derive(Serialize, Deserialize)]
struct Cursor {
    vault: Id,
    transfer: Id,
    root: Id,
    metadata: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attempt: Option<serde_json::Value>,
    plan: String,
    legacy: Option<String>,
    remaining: usize,
    last: Option<Sent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    in_flight: Vec<Sent>,
}

pub(super) struct Journal<'a, 't, H: Host, T> {
    engine: &'a Blocks<'t, H, T>,
    entry: String,
    mutation: String,
    cursor: Cursor,
    cursor_raw: Option<String>,
}

fn checksum(text: &str) -> String {
    digest(&FileDigest::of(text.as_bytes()).sha256)
}

impl<'a, 't, H: Host, T: Tables<Error: Into<H::Error>>> Journal<'a, 't, H, T> {
    pub fn new(
        engine: &'a Blocks<'t, H, T>,
        upload: http::Upload,
        sealed: &SealedRevision,
        pending: &StateRow,
    ) -> Self {
        Self {
            engine,
            entry: sealed.revision().entry_id.to_string(),
            mutation: upload.transfer.to_string(),
            cursor: Cursor {
                vault: engine.vault,
                transfer: upload.transfer,
                root: upload.root,
                metadata: checksum(sealed.wire()),
                attempt: pending
                    .dirty
                    .as_ref()
                    .and_then(|p| p.upload_attempt().cloned()),
                plan: String::new(),
                legacy: None,
                remaining: 0,
                last: None,
                in_flight: Vec::new(),
            },
            cursor_raw: None,
        }
    }

    async fn read(&self, key: &str) -> Result<Option<String>, H::Error> {
        let value = self
            .engine
            .stage(ResourceStage::Disk, async {
                self.engine
                    .tables
                    .upload_part(&self.entry, &self.mutation, key)
                    .await
                    .map_err(Into::into)
            })
            .await?;
        if value.as_ref().is_some_and(|s| s.len() > PART_LIMIT) {
            return Err(H::invalid("Oversized upload journal"));
        }
        Ok(value)
    }

    async fn write(&self, key: &str, expected: Option<&str>, value: &str) -> Result<(), H::Error> {
        if value.len() > PART_LIMIT {
            return Err(H::invalid("Oversized upload journal"));
        }
        let applied = self
            .engine
            .stage(ResourceStage::Disk, async {
                self.engine
                    .tables
                    .write_upload_part(&self.entry, &self.mutation, key, expected, value)
                    .await
                    .map_err(Into::into)
            })
            .await?;
        if !applied {
            return Err(H::invalid("Upload journal changed"));
        }
        Ok(())
    }

    async fn store(&self, key: &str, data: &impl Serialize) -> Result<String, H::Error> {
        let value = serde_json::to_string(data).map_err(|_| H::invalid("Invalid upload plan"))?;
        self.write(key, None, &value).await?;
        Ok(checksum(&value))
    }

    async fn load<R: serde::de::DeserializeOwned>(
        &self,
        key: &str,
        hash: &str,
    ) -> Result<R, H::Error> {
        let value = self
            .read(key)
            .await?
            .filter(|s| checksum(s) == hash)
            .ok_or_else(|| H::invalid("Missing or changed upload plan"))?;
        serde_json::from_str(&value).map_err(|_| H::invalid("Invalid upload plan"))
    }

    pub async fn save_page(&self, id: Id, page: &Parent) -> Result<String, H::Error> {
        self.store(&id.to_string(), page).await
    }

    pub async fn page(
        &self,
        plan: &Plan,
        manifest: &Manifest,
        i: usize,
    ) -> Result<(PagePlan, Vec<Child>), H::Error> {
        let descriptor = manifest.descriptor(i).map_err(H::invalid)?;
        let hash = plan
            .pages
            .get(i)
            .ok_or_else(|| H::invalid("Missing page journal"))?;
        let row: Parent = self.load(&descriptor.id.to_string(), hash).await?;
        let page = Page::decode(&row.decode::<H>()?).map_err(H::invalid)?;
        manifest.check_page(i, &page).map_err(H::invalid)?;
        if row.origins.len() != page.records().len() {
            return Err(H::invalid("Invalid journaled origins"));
        }
        let creates = row
            .children
            .iter()
            .filter(|c| c.intent == Intent::New)
            .map(|c| c.blob_id)
            .collect();
        Ok((
            PagePlan {
                page,
                origins: row.origins,
                creates,
            },
            row.children,
        ))
    }

    // Roll back only a definitively open, never committed upload. Legacy
    // migrations must keep the original authenticated local intent.
    pub async fn rollback(&self, pending: &StateRow) -> Result<Option<upload::Fresh>, H::Error> {
        let legacy = if pending.base.revision > 0 && pending.base.v3.is_none() {
            let Some(hash) = &self.cursor.legacy else {
                return Ok(None);
            };
            let record: Box<store::Record> = self.load("legacy", hash).await?;
            if record.entry_id != pending.entry_id
                || record.state().base != pending.base
                || record.has_v3()
            {
                return Err(H::invalid("Invalid legacy upload backup"));
            }
            Some(record)
        } else {
            None
        };
        Ok(Some(upload::Fresh { legacy }))
    }

    pub async fn ready(&mut self, plan: &Plan, objects: usize) -> Result<(), H::Error> {
        self.cursor.remaining = objects;
        self.cursor.plan = self.store(ROOT, plan).await?;
        let value =
            serde_json::to_string(&self.cursor).map_err(|_| H::invalid("Invalid upload cursor"))?;
        self.write(CURSOR, None, &value).await?;
        self.cursor_raw = Some(value);
        Ok(())
    }

    pub async fn restore(&mut self, target: &File) -> Result<Option<(Manifest, Plan)>, H::Error> {
        let Some(text) = self.read(CURSOR).await? else {
            return Ok(None);
        };
        let invalid = || H::invalid("Mismatched manifest journal");
        let cursor: Cursor = serde_json::from_str(&text).map_err(|_| invalid())?;
        if cursor.vault != self.engine.vault
            || cursor.transfer != self.cursor.transfer
            || cursor.root != self.cursor.root
            || cursor.metadata != self.cursor.metadata
            || cursor.attempt != self.cursor.attempt
        {
            return Err(invalid());
        }
        let plan: Plan = self.load(ROOT, &cursor.plan).await?;
        let manifest = Manifest::decode(&plan.root.decode::<H>()?).map_err(H::invalid)?;
        let (count, pages) = match manifest.members() {
            Members::Blocks(records) => (records.len(), 0),
            Members::Pages(records) => (records.len(), records.len()),
        };
        if manifest.file() != target.file
            || manifest.key_version() != self.engine.version
            || plan.root.origins.len() != count
            || plan.pages.len() != pages
        {
            return Err(invalid());
        }
        self.cursor = cursor;
        self.cursor_raw = Some(text);
        Ok(Some((manifest, plan)))
    }

    pub fn cache_scope(&self) -> String {
        format!("{}:{}", self.cursor.transfer, self.cursor.metadata)
    }

    pub fn remaining(&self) -> usize {
        self.cursor.remaining
    }

    pub fn last(&self) -> Option<&Sent> {
        self.cursor.last.as_ref()
    }

    pub fn in_flight(&self) -> &[Sent] {
        &self.cursor.in_flight
    }

    /// Entries that may still be unconfirmed on the server when resuming.
    /// Falls back to legacy `last` when `in_flight` is empty so legacy cursors
    /// and post-confirmation crashes reconcile seamlessly.
    pub fn pending_reconcile(&self) -> Vec<Sent> {
        if !self.cursor.in_flight.is_empty() {
            self.cursor.in_flight.clone()
        } else if let Some(last) = &self.cursor.last {
            vec![last.clone()]
        } else {
            Vec::new()
        }
    }

    /// Record an object durably in `in_flight` (bounded by `max_in_flight`)
    /// before issuing its HTTP PUT. Never regenerate a recorded body.
    pub async fn sending(&mut self, sent: Sent, max_in_flight: usize) -> Result<(), H::Error> {
        if max_in_flight == 0 || self.cursor.in_flight.len() >= max_in_flight {
            return Err(H::invalid("In-flight manifest cursor limit exceeded"));
        }
        let encode =
            |c: &Cursor| serde_json::to_string(c).map_err(|_| H::invalid("Invalid upload cursor"));
        let before = match &self.cursor_raw {
            Some(raw) => raw.clone(),
            None => encode(&self.cursor)?,
        };
        self.cursor.remaining = self
            .cursor
            .remaining
            .checked_sub(1)
            .ok_or_else(|| H::invalid("Exhausted manifest cursor"))?;
        self.cursor.last = Some(sent.clone());
        self.cursor.in_flight.push(sent);
        let after = encode(&self.cursor)?;
        self.write(CURSOR, Some(&before), &after).await?;
        self.cursor_raw = Some(after);
        Ok(())
    }

    /// Remove a confirmed `"live"` object from `in_flight` and persist the cursor.
    pub async fn confirm(&mut self, id: Id) -> Result<(), H::Error> {
        let Some(pos) = self.cursor.in_flight.iter().position(|s| s.id == id) else {
            return Ok(());
        };
        let encode =
            |c: &Cursor| serde_json::to_string(c).map_err(|_| H::invalid("Invalid upload cursor"));
        let before = match &self.cursor_raw {
            Some(raw) => raw.clone(),
            None => encode(&self.cursor)?,
        };
        self.cursor.in_flight.remove(pos);
        let after = encode(&self.cursor)?;
        self.write(CURSOR, Some(&before), &after).await?;
        self.cursor_raw = Some(after);
        Ok(())
    }
}

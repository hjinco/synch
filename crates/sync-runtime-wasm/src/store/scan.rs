//! The host visits every page in its current transaction. Reuse a decoded
//! projection only for an exact match of the original, validated JS string.
use super::{Tables, encode, invalid};
use js_sys::{Error, JsString};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use sync_runtime::local::reconcile::{Entries, Entry};
use sync_vault_store::{self as store, Record, ScanFields};
use wasm_bindgen::prelude::*;

/// An opt-in wire format for identical live sides. Restore the same
/// projection before validating v3 and handing records to the runtime.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct PairedPage {
    paired: Vec<Paired>,
}

// Sequence order matches pair() in entry-store.ts.
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Paired {
    entry_id: String,
    path: String,
    revision: u64,
    hash: String,
    blob_id: Option<String>,
    mtime: f64,
    size: f64,
    local_updated: f64,
    remote_updated: f64,
    // Only an explicit null encodes a legacy pair.
    #[serde(deserialize_with = "serde::Deserialize::deserialize")]
    v3: Option<Box<store::RevisionInfo>>,
}

impl From<Paired> for Record {
    fn from(row: Paired) -> Self {
        Self {
            entry_id: row.entry_id,
            local_known: true,
            local_deleted: false,
            local_path: Some(row.path.clone()),
            local_hash: Some(row.hash.clone()),
            local_blob_id: row.blob_id.clone(),
            local_v3: row.v3.clone(),
            local_mtime: Some(row.mtime),
            local_size: Some(row.size),
            local_updated_at: row.local_updated,
            remote_known: true,
            remote_deleted: false,
            remote_path: Some(row.path),
            remote_hash: Some(row.hash.clone()),
            remote_blob_id: row.blob_id.clone(),
            remote_v3: row.v3.clone(),
            remote_revision: row.revision,
            remote_updated_at: row.remote_updated,
            base_deleted: false,
            base_revision: row.revision,
            base_hash: Some(row.hash),
            base_blob_id: row.blob_id,
            base_v3: row.v3,
            ..Self::default()
        }
    }
}

fn scan_page(json: &str, fields: store::ScanFields) -> Result<Vec<Record>, serde_json::Error> {
    if matches!(fields, store::ScanFields::Reconcile) && json.starts_with('{') {
        let page: PairedPage = serde_json::from_str(json)?;
        Ok(page.paired.into_iter().map(Record::from).collect())
    } else {
        serde_json::from_str(json)
    }
}

fn incomplete() -> JsValue {
    Error::new("Incomplete sync entry snapshot.").into()
}

fn decode_page(key: &JsString, fields: ScanFields) -> Result<Vec<Record>, JsValue> {
    let json = String::from(key);
    // wasm-bindgen replaces an unpaired UTF-16 code unit with U+FFFD.
    // Don't let a malformed path silently select a different file.
    if json.contains(char::REPLACEMENT_CHARACTER) && !key.is_valid_utf16() {
        return Err(Error::new("Invalid sync entry batch").into());
    }
    let page = scan_page(&json, fields).map_err(|_| Error::new("Invalid sync entry batch"))?;
    for record in &page {
        record.validate_v3().map_err(invalid)?;
    }
    Ok(page)
}

struct Snapshot<T> {
    state: T,
    total: Option<usize>,
    seen: usize,
}

impl Tables {
    // IndexedDB requires a synchronous callback. Count every input record
    // before projection, including rows skipped by a read-only query.
    async fn pages<T: 'static>(
        &self,
        fields: ScanFields,
        initial: T,
        mut append: impl FnMut(&mut T, JsString, usize, usize) -> Result<usize, JsValue> + 'static,
    ) -> Result<T, JsValue> {
        let result = Rc::new(Cell::new(Some(Snapshot {
            state: initial,
            total: None,
            seen: 0,
        })));
        let output = result.clone();
        let visit = Closure::<dyn FnMut(JsValue, JsValue) -> Result<(), JsValue>>::new(
            move |key: JsValue, count: JsValue| {
                // A failed visitor invalidates the whole transaction even
                // if a host catches the exception and continues visiting.
                let mut snapshot = output.take().ok_or_else(incomplete)?;
                if !key.is_string() {
                    return Err(Error::new("Invalid sync entry batch").into());
                }
                let total = count
                    .as_f64()
                    .filter(|&n| n == (n as usize) as f64)
                    .ok_or_else(incomplete)? as usize;
                if *snapshot.total.get_or_insert(total) != total {
                    return Err(incomplete());
                }
                let length = append(
                    &mut snapshot.state,
                    key.unchecked_into(),
                    snapshot.seen,
                    total,
                )?;
                if length > total - snapshot.seen {
                    return Err(incomplete());
                }
                snapshot.seen += length;
                output.set(Some(snapshot));
                Ok(())
            },
        );
        self.scan_entries(
            encode(&fields)?,
            visit.as_ref().unchecked_ref(),
            matches!(fields, ScanFields::Reconcile),
        )
        .await?;
        let snapshot = result.take().ok_or_else(incomplete)?;
        if snapshot.total != Some(snapshot.seen) {
            return Err(incomplete());
        }
        Ok(snapshot.state)
    }

    pub(super) async fn project_pages<T: 'static>(
        &self,
        fields: ScanFields,
        project: fn(&Record) -> Option<T>,
    ) -> Result<Vec<T>, JsValue> {
        self.pages(fields, Vec::new(), move |rows, key, _, _| {
            let page = decode_page(&key, fields)?;
            rows.extend(page.iter().filter_map(project));
            Ok(page.len())
        })
        .await
    }
}

// Replacing the handle on detach also isolates a scan that is still awaiting
// its transaction. No cache roots a store, file handle or vault key.
#[derive(Default)]
pub(crate) struct ScanCache(RefCell<Rc<IndexCache>>);

impl ScanCache {
    pub(crate) fn reset(&self) {
        self.0.replace(Default::default());
    }

    pub(crate) fn current(&self) -> Rc<IndexCache> {
        self.0.borrow().clone()
    }
}

#[derive(Default)]
pub(crate) struct IndexCache {
    pub(crate) uploads: crate::local::observed::Uploads,
    pages: Cell<Option<(Entries, Vec<Page>)>>,
    pub(crate) poll: RefCell<Option<crate::local::scan::PollSnapshot>>,
}

struct Page {
    key: JsString,
    length: usize,
    charge: usize,
}

struct Index {
    rows: Vec<Entry>,
    pages: Vec<Page>,
    next: usize,
    remaining: usize,
}

impl Index {
    fn append(&mut self, key: JsString, start: usize, total: usize) -> Result<usize, JsValue> {
        if self.next == 0 && self.rows.len() != total {
            self.pages.clear();
            self.rows = Vec::new();
            self.rows
                .try_reserve_exact(total)
                .map_err(|_| Error::new("Cannot allocate sync index"))?;
        }
        let old = self.pages.get(self.next);
        if let Some(page) = old
            && page.key == key
        {
            self.remaining = self.remaining.saturating_sub(page.charge);
            self.next += 1;
            return Ok(page.length);
        }
        let records = decode_page(&key, ScanFields::Reconcile)?;
        let length = records.len();
        if length > total - start {
            return Err(incomplete());
        }
        // If boundaries move, no later offset is known to be valid.
        if old.is_none_or(|p| p.length != length) {
            self.pages.truncate(self.next);
            self.rows.truncate(start);
        }
        let projection = records.iter().map(|r| Entry::from(r.reconcile_state()));
        if start == self.rows.len() {
            self.rows.extend(projection);
        } else {
            for (row, new) in self.rows[start..].iter_mut().zip(projection) {
                *row = new;
            }
        }
        // Only retain snapshots made entirely of clean pairs. Estimate
        // both the JS string and the repeated paths, hashes, IDs and
        // revision metadata owned by the projected local and remote rows.
        let charge = (key.length() as usize)
            .saturating_mul(8)
            .saturating_add(length.saturating_mul(size_of::<Entry>() + 256));
        if length == 0 || charge > self.remaining || !key.starts_with("{", 0) {
            self.remaining = 0;
        } else {
            self.remaining -= charge;
            let page = Page {
                key,
                length,
                charge,
            };
            if self.next == self.pages.len() {
                self.pages.push(page);
            } else {
                self.pages[self.next] = page;
            }
        }
        self.next += 1;
        Ok(length)
    }
}

impl IndexCache {
    pub(crate) async fn load(
        &self,
        tables: &Tables,
        budget: &crate::memory::ByteBudget,
    ) -> Result<Entries, JsValue> {
        let (rows, pages) = self
            .pages
            .take()
            .and_then(|(rows, pages)| Rc::try_unwrap(rows).ok().map(|rows| (rows, pages)))
            .unwrap_or_default();
        let limit = (budget.bulk_capacity() / 8).min(32 << 20) as usize;
        let index = Index {
            rows,
            pages,
            next: 0,
            remaining: limit,
        };
        let index = tables
            .pages(ScanFields::Reconcile, index, Index::append)
            .await?;
        let edits = tables.edits();
        let mut rows = index.rows;
        if !edits.is_empty() {
            edits.project(&mut rows, |r| &r.entry_id, |r| r.reconcile_state().into());
            return Ok(Rc::new(rows));
        }
        let rows = Rc::new(rows);
        if index.remaining > 0 && !rows.is_empty() && index.next == index.pages.len() {
            self.pages.set(Some((rows.clone(), index.pages)));
        }
        Ok(rows)
    }
}

//! Scheduled transfers are bound to the socket, rules and store that admitted
//! the drain. One operation owns a block slot at a time.
use super::*;
use crate::{
    Progress,
    checkpoint::PushCheckpoint,
    pull::{After, Request},
    scheduler::{PushResult, Stale, StopReason},
};
use futures_util::{StreamExt, stream::FuturesUnordered};
use http::batch::Direction;
use serde::Deserialize;
use std::collections::{HashSet, VecDeque};

mod changes;
mod config;
mod cycles;
mod intent;
mod merge;
mod metadata;
mod moves;
mod pull;
mod push;
mod replacement;
mod selection;
mod stale;
mod upgrade;
const PAGE: usize = 100;
const LEGACY_LIST: usize = 500;
const LARGE_LIST: usize = 1_000;
const DESKTOP_LIST: usize = 2_000;
// Stop extending either direction periodically so aliases, ownership
// claims and completed group indexes stay bounded even on very long runs.
const MAX_REFILLS: usize = 7;

pub type Page = crate::pull::Page<Listed>;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listed {
    #[serde(deserialize_with = "crate::safe_integer")]
    updated_seq: u64,
    pub(super) entry_id: Id,
    pub(super) revision: u64,
    pub(super) deleted: bool,
    // Only historical v2 deletions use this field as authenticated data.
    pub(super) blob_id: Option<String>,
    pub(super) content_ref: Option<ContentRef<Id>>,
    root_cipher_bytes: Option<u64>,
    pub(super) encrypted_metadata: String,
    updated_at: f64,
}

impl Listed {
    pub(super) fn revision(&self) -> Revision {
        Revision {
            entry_id: self.entry_id,
            revision: self.revision,
            op: if self.deleted {
                Operation::Delete
            } else {
                Operation::Upsert
            },
            content_ref: self.content_ref,
        }
    }

    // Check public bounds even when this client cannot open the metadata.
    // Only a legacy whole root can be waiting for a size from the catalog.
    fn valid_root(&self) -> bool {
        use sync_content::v3::{MAX_BLOCK, MAX_INDEX_CIPHER, OVERHEAD};
        match (self.deleted, self.content_ref, self.root_cipher_bytes) {
            (true, None, None) | (false, Some(ContentRef::WholeV2(_)), None) => true,
            (false, Some(ContentRef::WholeV2(root)), Some(n)) => {
                http::Whole::new(self.entry_id, self.revision, root, n, None).is_ok()
            }
            (false, Some(ContentRef::Block(_)), Some(n)) => {
                (OVERHEAD as u64..=(MAX_BLOCK + OVERHEAD) as u64).contains(&n)
            }
            (false, Some(ContentRef::Manifest(_)), Some(n)) => {
                (OVERHEAD as u64 + 1..=MAX_INDEX_CIPHER as u64).contains(&n)
            }
            _ => false,
        }
    }

    fn live(self) -> Option<Remote> {
        Some(Remote {
            entry_id: self.entry_id,
            revision: self.revision,
            deleted: self.deleted,
            content_ref: self.content_ref?,
            root_cipher_bytes: self.root_cipher_bytes?,
            encrypted_metadata: self.encrypted_metadata,
            updated_at: self.updated_at,
        })
    }
}

impl crate::pull::Page<Listed> {
    pub(super) fn restore_page(
        self,
        request: &mut Request,
        floor: u64,
    ) -> Result<Vec<Listed>, &'static str> {
        self.validate(request, floor)?;
        if self.has_more && request.entry_ids.is_some() {
            return Err("Incomplete restore snapshot");
        }
        request.target_cursor = Some(self.target_cursor);
        request.after = self.next_after;
        Ok(self.entries)
    }

    pub(super) fn single_live(mut self, request: &Request) -> Result<Remote, &'static str> {
        self.validate(request, 0)?;
        if self.has_more || self.entries.len() != 1 {
            return Err("Incomplete restore snapshot");
        }
        self.entries
            .pop()
            .and_then(Listed::live)
            .ok_or("Missing restore base")
    }

    fn validate(&self, request: &Request, floor: u64) -> Result<(), &'static str> {
        let invalid = "Invalid v3 entry snapshot";
        // Older servers and pages with large encrypted metadata stop at 500.
        // Only accept that boundary on an unfiltered large continuation.
        let legacy_page = request.after.is_some()
            && request.entry_ids.is_none()
            && matches!(request.limit, LARGE_LIST | DESKTOP_LIST)
            && self.entries.len() == LEGACY_LIST;
        if self.target_cursor < floor
            || !self.matches_target(request.target_cursor)
            || self.entries.len() > request.limit
            || self.has_more != self.next_after.is_some()
            || self.has_more && self.entries.len() != request.limit && !legacy_page
        {
            return Err(invalid);
        }
        let mut seen = HashSet::new();
        let mut previous = request.after.clone();
        for item in &self.entries {
            let id = item.entry_id.to_string();
            if !(1..=crate::MAX_SAFE_INTEGER).contains(&item.revision)
                || !sync_platform::is_safe_size(item.updated_at)
                || !item.valid_root()
                || item.updated_seq <= request.since_cursor
                || item.updated_seq > self.target_cursor
                || previous
                    .as_ref()
                    .is_some_and(|p| !p.precedes(item.updated_seq, &id))
                || !seen.insert(item.entry_id)
                || request
                    .entry_ids
                    .as_ref()
                    .is_some_and(|ids| !ids.contains(&id))
            {
                return Err(invalid);
            }
            previous = Some(After {
                updated_seq: item.updated_seq,
                entry_id: id,
            });
        }
        if let Some(next) = &self.next_after
            && previous.as_ref() != Some(next)
        {
            return Err(invalid);
        }
        Ok(())
    }
}

enum Window<'a, J, T> {
    Admitting {
        waiting: &'a mut VecDeque<J>,
        may_start: &'a mut bool,
    },
    Finished(T, &'a mut bool),
    // No immediately ready completion remains. Flush any follow-up reads
    // before waiting for a slower peer or giving up the window's claims.
    Flush,
}

pub(super) struct Queue<'a, H: Host, T, S> {
    pub read_only: bool,
    pub schedule: Option<&'a std::cell::RefCell<crate::scheduler::Schedule>>,
    pub events: &'a crate::local::events::EventGate,
    pub blocks: Blocks<'a, H, T>,
    pub store: &'a S,
    pub selection: crate::pull::SelectionCheck<(u64, u32)>,
    pub check: &'a dyn Fn() -> Result<(), H::Error>,
    pub report: &'a dyn Fn(Progress) -> Result<(), H::Error>,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    // Plan independent paths up to a page. The live window below controls
    // how many files may actually start, even after limits change.
    fn group_limit(&self) -> usize {
        if self.blocks.host.stages().is_some() {
            PAGE
        } else {
            self.snapshot_width()
        }
    }

    // Group pending edits in pages of 100. Leave smaller budgets on
    // short pages, and keep targeted lookups at the 100-ID protocol limit.
    fn listing_window(&self) -> usize {
        self.blocks
            .host
            .budget()
            .resource_limits()
            .map_or(PAGE, |limits| {
                PAGE * (limits.bytes / (48 << 20)).clamp(1, 5) as usize
            })
    }

    // Allow room for both the current listing and one prefetched page.
    fn pull_window(&self) -> usize {
        match self.blocks.host.budget().resource_limits() {
            Some(limits) if limits.large_desktop_budget() => DESKTOP_LIST,
            Some(limits) if limits.wide_batches() => LARGE_LIST,
            _ => self.listing_window(),
        }
    }

    fn snapshot_width(&self) -> usize {
        let host = &self.blocks.host;
        let budget = host.budget();
        // An Obsidian snapshot holds a whole file and its bridge copy. Size
        // the window for full direct blocks. Each attempt still reserves its
        // actual cost, including exclusive admission for oversized files.
        let Some(reader @ manifest::Reader::Snapshot { .. }) = host.reader() else {
            return 1;
        };
        let Some(cost) = reader.reservation(sync_content::v3::MAX_BLOCK as u64, false) else {
            return 1;
        };
        (budget.bulk_capacity() / cost).clamp(1, 4) as usize
    }

    fn check(&self) -> Result<(), H::Error> {
        self.blocks.check_generation()?;
        (self.check)()
    }

    // Run only outside the guarded transfer and its path locks. A cancelled
    // scan must be retried before the next transfer on the same store.
    async fn reconcile_dispatches(
        &self,
        scan: impl AsyncFnOnce() -> Result<(), H::Error>,
    ) -> Result<bool, H::Error> {
        if self.read_only {
            return Ok(false);
        }
        self.blocks
            .coordinator
            .rescan_if_needed(async || {
                self.check()?;
                scan().await?;
                self.check()
            })
            .await
    }

    // Dropping a future does not cancel a host copy or commit. On error,
    // keep the locks of started operations until they settle, without
    // starting queued peers or reporting progress past the failure.
    async fn run_window<J, F: Future>(
        &self,
        direction: Direction,
        stop: &std::cell::Cell<bool>,
        saves: Option<&crate::scheduler::SaveSignal>,
        mut pending: VecDeque<J>,
        start: impl Fn(J) -> F,
        mut observe: impl AsyncFnMut(Window<'_, J, F::Output>) -> Result<(), H::Error>,
    ) -> Result<(), H::Error> {
        let mut active = FuturesUnordered::new();
        let limit = pending.len();
        let mut foreground = false;
        let mut flush = false;
        let result = async {
            loop {
                // The final acknowledgement can expose a new save. Give it
                // one admission check before releasing this window's claims.
                while !stop.get() && (!pending.is_empty() || !active.is_empty() || saves.is_some())
                {
                    let window = self.blocks.preparation_window(direction);
                    let width = window.unwrap_or(limit) + self.blocks.waiting_metadata();
                    // Attachments waiting for bulk grants can fill the window
                    // while protected capacity is idle. Allow one foreground
                    // offer to reach admission. Every resource limit still applies.
                    let extra = active.len() >= width;
                    if extra && (saves.is_none() || window.is_none() || foreground) {
                        break;
                    }
                    let mut may_start = !extra;
                    self.check()?;
                    observe(Window::Admitting {
                        waiting: &mut pending,
                        may_start: &mut may_start,
                    })
                    .await?;
                    if !may_start {
                        break;
                    }
                    let Some(job) = pending.pop_front() else {
                        break;
                    };
                    if !stop.get() {
                        foreground |= extra;
                        let work = start(job);
                        active.push(async move { (extra, work.await) });
                    }
                }
                if active.is_empty() && !flush {
                    return Ok(());
                }
                let item = std::future::poll_fn(|cx| {
                    use std::task::Poll;
                    if !stop.get() && saves.is_some_and(|signal| signal.changed(cx.waker())) {
                        return Poll::Ready(None);
                    }
                    let waiting = || {
                        self.blocks.waiting_metadata()
                            + self.blocks.preparation_window(direction).unwrap_or(0)
                    };
                    let before = waiting();
                    let next = active.poll_next_unpin(cx);
                    if next.is_pending()
                        && pending.is_empty()
                        && let Some(batches) = &self.blocks.batches
                    {
                        batches.flush_tail(active.len());
                    }
                    if next.is_pending()
                        && (flush || (!stop.get() && !pending.is_empty() && waiting() > before))
                    {
                        // A file joined a batch without a job finishing.
                        return Poll::Ready(None);
                    }
                    next
                })
                .await;
                let Some((extra, item)) = item else {
                    if flush {
                        observe(Window::Flush).await?;
                        flush = false;
                    }
                    continue;
                };
                if extra {
                    foreground = false;
                }
                observe(Window::Finished(item, &mut flush)).await?;
            }
        }
        .await;
        if result.is_err() {
            stop.set(true);
            while !active.is_empty() {
                self.check()?;
                active.next().await;
            }
        }
        result
    }

    async fn list(&self, request: &Request, floor: u64) -> Result<Page, H::Error> {
        self.check()?;
        let page = self.blocks.host.list(request).await?;
        self.check()?;
        page.validate(request, floor).map_err(H::invalid)?;
        Ok(page)
    }

    async fn checkpoint(&self, from: u64, to: u64) -> Result<(), H::Error> {
        self.check()?;
        if to > from {
            self.store.checkpoint(to).await?;
            self.check()?;
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Paths(std::collections::BTreeSet<String>);

impl Paths {
    pub(super) fn overlap(a: &str, b: &str) -> bool {
        let under = |path: &str, root: &str| {
            path.strip_prefix(root)
                .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
        };
        under(a, b) || under(b, a)
    }

    pub(super) fn add(&mut self, path: &str) -> bool {
        let key = rules::path_alias_key(path);
        if key
            .match_indices('/')
            .any(|(i, _)| self.0.contains(&key[..i]))
        {
            return false;
        }
        let prefix = format!("{key}/");
        if self
            .0
            .range(prefix..)
            .next()
            .is_some_and(|p| Self::overlap(p, &key))
        {
            return false;
        }
        self.0.insert(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn aliases_ancestors_and_descendants_conflict_in_either_order() {
        for (a, b) in [
            ("notes", "Notes/file.md"),
            ("notes/file.md", "Notes/FILE.md"),
            ("a/b", "a/b/c/d"),
            ("é", "e\u{301}/a.md"),
        ] {
            for (first, second) in [(a, b), (b, a)] {
                let mut paths = Paths::default();
                assert!(paths.add(first));
                assert!(paths.add("notes-other"));
                assert!(paths.add("notes.txt"));
                assert!(!paths.add(second));
            }
        }
    }

    #[test]
    fn continuation_must_match_the_last_entry_and_keep_the_original_snapshot() {
        let item = |n: u64| {
            json!({
                "entryId":format!("00000000-0000-4000-8000-{n:012}"),
                "updatedSeq":n,"revision":1,"updatedAt":9,"deleted":false,"rootCipherBytes":45,
                "contentRef":{"rootKind":"block","rootId":"00000000-0000-4000-8000-000000000012"},
                "encryptedMetadata":"unopened"
            })
        };
        let mut request = Request {
            since_cursor: 3,
            target_cursor: None,
            after: None,
            limit: 2,
            entry_ids: None,
        };
        let mut page: Page = serde_json::from_value(json!({
            "targetCursor":8,"hasMore":true,"entries":[item(4),item(6)],
            "nextAfter":{"entryId":item(6)["entryId"],"updatedSeq":6}
        }))
        .unwrap();
        assert!(page.validate(&request, 3).is_ok());
        page.next_after.as_mut().unwrap().updated_seq = 5;
        assert!(page.validate(&request, 3).is_err());
        page.next_after.as_mut().unwrap().updated_seq = 6;
        request.after = page.next_after.take();
        request.target_cursor = Some(page.target_cursor);
        let mut following: Page = serde_json::from_value(
            json!({"targetCursor":8,"hasMore":false,"entries":[item(7),item(8)]}),
        )
        .unwrap();
        assert!(following.validate(&request, 3).is_ok());
        following.target_cursor = 9;
        assert!(following.validate(&request, 3).is_err());
        following.target_cursor = 8;
        following.entries[0] = serde_json::from_value(item(6)).unwrap();
        assert!(following.validate(&request, 3).is_err());
    }
}

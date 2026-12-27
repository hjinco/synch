use super::*;
use std::collections::{BTreeMap, BTreeSet};
use sync_content::v3::{
    MAX_BLOCK, MIN_BLOCK, PAGE_SIZE,
    plan::{self, MemoryIndex, Previous, Scope},
};

/// The adapter must be able to check the live file again after planning.
/// An in-memory slice of a snapshot is never a range read on the vault.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reader {
    Snapshot {
        limit: u64,
    },
    /// Repeat the bounded, EOF- and identity-checked pass for missing data.
    Sequential,
    /// A sequential source with additional exact reads on the same handle.
    Ranges,
}

impl Reader {
    // A snapshot must fit the adapter and the JS typed array boundary.
    // Streamed verification does not retain the complete file.
    pub(in crate::transfer::v3) fn verifies(self, length: u64) -> bool {
        match self {
            Self::Snapshot { limit } => length <= limit.min(u32::MAX as u64),
            Self::Sequential | Self::Ranges => length <= sync_content::v3::MAX_FILE,
        }
    }
}

/// One upload attempt, from the first byte through acknowledgement.
/// Verification must observe the live path even after releasing the bytes.
#[allow(async_fn_in_trait)]
pub trait Source {
    type Error;
    type Bytes: Bytes;
    async fn prepare_previous(&mut self, _pages: usize) -> Result<bool, Self::Error> {
        Ok(true)
    }
    /// False discards the entire optional base, never a partial index.
    async fn remember(&mut self, id: Id, page: Page) -> Result<bool, Self::Error>;
    async fn plan(
        &mut self,
        scope: Scope,
        previous: Option<Previous<'_>>,
    ) -> Result<plan::Root, Self::Error>;
    async fn page(&self, id: Id) -> Result<PagePlan, Self::Error>;
    async fn read(&self, offset: u64, length: u32) -> Result<Self::Bytes, Self::Error>;
    /// Move a complete snapshot into a direct seal without copying a
    /// range. The live source checks must still work after this handoff.
    fn take_direct(&mut self) -> Option<Charged<Self::Bytes>> {
        None
    }
    fn observed_mtime(&self) -> Option<f64> {
        None
    }
    /// The exact bytes scanned by this attempt remain immutable through
    /// transfer. A recovered journal always revalidates its own records.
    fn immutable_snapshot(&self) -> bool {
        false
    }
    /// Hosts with an open file handle can detect replacement mid-transfer.
    async fn check_open(&self) -> Result<(), Self::Error> {
        Ok(())
    }
    fn release_bytes(&mut self) {}
    async fn check(&self) -> Result<(), Self::Error>;
    /// Only a verified content mismatch can supersede a fresh upload.
    /// Keep read failures and ambiguous identity changes as errors.
    async fn check_current(&self) -> Result<bool, Self::Error> {
        self.check().await.map(|()| true)
    }
}

pub struct PagePlan {
    pub page: Page,
    pub origins: Vec<Origin>,
    /// New blocks declared by this page (lowest page UUID wins).
    pub creates: BTreeSet<Id>,
}

/// Private to one attempt. Page records and block lookups have separate
/// namespaces so the builder can still require a fresh lookup index.
#[allow(async_fn_in_trait)]
pub trait Scratch {
    type Error;
    type Index: plan::Index;
    fn index(&self) -> Self::Index;
    fn full(error: &Self::Error) -> bool;
    async fn remember(&self, id: Id, page: Page) -> Result<(), Self::Error>;
    async fn load(&self, id: Id) -> Result<Page, Self::Error>;
    async fn close(self) -> Result<(), Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait SnapshotHost: FileSource + Worker {
    type Scratch: Scratch<Error = Self::Error>;
    async fn open_scratch(&self) -> Result<Option<Self::Scratch>, Self::Error>;
}

/// A host-admitted snapshot. The planner verifies its digest against the
/// queued edit before any declaration or content transfer.
pub struct Buffered<H: SnapshotHost> {
    host: H,
    path: String,
    bytes: Option<Charged<H::Bytes>>,
    observed_mtime: Option<f64>,
    expected: FileDigest,
    pages: Pages,
    spill: Option<H::Scratch>,
}

impl<H: SnapshotHost> Buffered<H> {
    pub async fn open(
        host: H,
        grant: &Grant<H>,
        path: &str,
        expected: FileDigest,
    ) -> Result<Self, H::Error> {
        let bytes = grant
            .allocate_async(expected.length, async |hold| {
                host.snapshot(path, expected.length, hold).await
            })
            .await?;
        Self::from_bytes(host, path, expected, bytes, None)
    }

    pub fn observed(
        host: H,
        grant: &Grant<H>,
        path: &str,
        expected: FileDigest,
        bytes: H::Bytes,
        mtime: f64,
    ) -> Result<Self, H::Error> {
        if bytes.snapshot_sha256() != Some(expected.sha256) || !mtime.is_finite() {
            return Err(H::invalidated(TransferChange::UploadSource));
        }
        Self::from_bytes(host, path, expected, grant.track(bytes)?, Some(mtime))
    }

    fn from_bytes(
        host: H,
        path: &str,
        expected: FileDigest,
        bytes: Charged<H::Bytes>,
        observed_mtime: Option<f64>,
    ) -> Result<Self, H::Error> {
        if bytes.len() as u64 != expected.length {
            return Err(H::invalidated(TransferChange::UploadSource));
        }
        Ok(Self {
            host,
            path: path.into(),
            bytes: Some(bytes),
            observed_mtime,
            expected,
            pages: Pages::default(),
            spill: None,
        })
    }
}

// Scratch contains only authenticated records and planning decisions.
// Cap prior pages independently of the new (possibly much smaller) file.
#[derive(Default)]
struct Pages {
    previous: BTreeMap<Id, Page>,
    planned: BTreeMap<Id, plan::PlannedPage>,
    owners: BTreeMap<Id, Id>,
}

struct Planner<'a, H: SnapshotHost> {
    spill: Option<&'a H::Scratch>,
    host: &'a H,
    pages: &'a mut Pages,
}

impl<H: SnapshotHost> plan::Host for Planner<'_, H>
where
    H::Error: From<&'static str>,
{
    type Error = H::Error;
    fn fresh_id(&mut self) -> Result<Id, H::Error> {
        self.host.uuid()
    }
    async fn load_page(&mut self, id: Id) -> Result<Page, H::Error> {
        if let Some(spill) = self.spill {
            return spill.load(id).await;
        }
        self.pages
            .previous
            .get(&id)
            .cloned()
            .ok_or_else(|| H::invalid("Missing base page"))
    }
    async fn stage_page(&mut self, page: plan::PlannedPage) -> Result<(), H::Error> {
        let id = page.descriptor.id;
        for (block, origin) in page.page.records().iter().zip(&page.blocks) {
            if *origin != Origin::Verified {
                self.pages
                    .owners
                    .entry(block.id)
                    .and_modify(|owner| *owner = id.min(*owner))
                    .or_insert(id);
            }
        }
        if self.pages.planned.insert(id, page).is_some() {
            return Err(H::invalid("Duplicate planned page"));
        }
        Ok(())
    }
}

// Even a u32-sized snapshot has at most 4096 cuts. Include page IDs
// and both root IDs when sharing the bounded in-memory object index.
fn fits_memory(length: u64, pages: usize) -> bool {
    let cuts = length.div_ceil(MIN_BLOCK as u64).max(1);
    let new_ids = cuts + cuts.div_ceil(PAGE_SIZE as u64) + 1;
    pages <= 4 && new_ids + (pages * (PAGE_SIZE + 1) + 1) as u64 <= MemoryIndex::CAPACITY as u64
}

impl<H: SnapshotHost> Buffered<H>
where
    H::Error: From<&'static str>,
{
    async fn scan<I: plan::Index>(
        &mut self,
        scope: Scope,
        previous: Option<Previous<'_>>,
        index: I,
        spill: Option<&H::Scratch>,
    ) -> Result<plan::Root, H::Error>
    where
        H::Error: From<I::Error>,
    {
        let bytes = self
            .bytes
            .as_ref()
            .ok_or_else(|| H::invalid("Released snapshot"))?;
        let scan = plan::Scan::new(
            scope,
            index,
            Planner {
                host: &self.host,
                spill,
                pages: &mut self.pages,
            },
            previous.map(|p| (scope, p)),
            self.expected.length,
        )
        .await?;
        let (root, _) = scan
            .snapshot(&**bytes, async || self.host.yield_upload().await)
            .await?;
        Ok(root)
    }
}

impl<H: SnapshotHost> Source for Buffered<H>
where
    H::Error: From<&'static str> + From<<<H::Scratch as Scratch>::Index as plan::Index>::Error>,
{
    type Error = H::Error;
    type Bytes = H::Bytes;

    async fn prepare_previous(&mut self, pages: usize) -> Result<bool, H::Error> {
        if fits_memory(self.expected.length, pages) {
            return Ok(true);
        }
        match self.host.open_scratch().await {
            Ok(spill) => self.spill = spill,
            Err(e) if H::Scratch::full(&e) => return Ok(false),
            Err(e) => return Err(e),
        }
        Ok(self.spill.is_some())
    }
    async fn remember(&mut self, id: Id, page: Page) -> Result<bool, H::Error> {
        if let Some(spill) = &self.spill {
            return match spill.remember(id, page).await {
                Ok(()) => Ok(true),
                Err(e) if H::Scratch::full(&e) => {
                    self.spill.take().unwrap().close().await?;
                    Ok(false)
                }
                Err(e) => Err(e),
            };
        }
        if !fits_memory(self.expected.length, self.pages.previous.len() + 1)
            || self.pages.previous.insert(id, page).is_some()
        {
            return Err(H::invalid("Invalid or oversized page index"));
        }
        Ok(true)
    }
    async fn plan(
        &mut self,
        scope: Scope,
        previous: Option<Previous<'_>>,
    ) -> Result<plan::Root, H::Error> {
        if let Some(spill) = self.spill.take() {
            let result = self
                .scan(scope, previous, spill.index(), Some(&spill))
                .await;
            let closed = spill.close().await;
            if !result.as_ref().is_err_and(H::Scratch::full) {
                let root = result?;
                closed?;
                return Ok(root);
            }
            // The attempt is still an unsent draft. Discard every provisional
            // decision and partition the same snapshot without a base.
            closed?;
            self.pages = Pages::default();
            return self.scan(scope, None, MemoryIndex::default(), None).await;
        }
        let result = self
            .scan(scope, previous, MemoryIndex::default(), None)
            .await;
        self.pages.previous.clear();
        result
    }
    async fn page(&self, id: Id) -> Result<PagePlan, H::Error> {
        let page = self
            .pages
            .planned
            .get(&id)
            .ok_or_else(|| H::invalid("Missing planned page"))?;
        Ok(PagePlan {
            page: page.page.clone(),
            origins: page.blocks.clone(),
            creates: page
                .page
                .records()
                .iter()
                .filter_map(|block| {
                    (self.pages.owners.get(&block.id) == Some(&id)).then_some(block.id)
                })
                .collect(),
        })
    }
    async fn read(&self, offset: u64, length: u32) -> Result<H::Bytes, H::Error> {
        if length as usize > MAX_BLOCK
            || offset
                .checked_add(length.into())
                .is_none_or(|n| n > self.expected.length)
        {
            return Err(H::invalid("Invalid block range"));
        }
        let source = self
            .bytes
            .as_ref()
            .ok_or_else(|| H::invalid("Released snapshot"))?;
        Ok(source.copy_range(offset as usize, length as usize))
    }
    fn take_direct(&mut self) -> Option<Charged<Self::Bytes>> {
        if self.immutable_snapshot() {
            self.bytes.take()
        } else {
            None
        }
    }
    fn observed_mtime(&self) -> Option<f64> {
        self.observed_mtime
    }
    fn immutable_snapshot(&self) -> bool {
        self.bytes
            .as_ref()
            .is_some_and(|b| H::Bytes::STABLE || b.snapshot_sha256().is_some())
    }
    fn release_bytes(&mut self) {
        self.bytes = None;
        self.pages = Pages::default();
    }
    async fn check(&self) -> Result<(), H::Error> {
        if !self.check_current().await? {
            return Err(H::invalidated(TransferChange::UploadSource));
        }
        Ok(())
    }
    async fn check_current(&self) -> Result<bool, H::Error> {
        let (hash, length) = self
            .host
            .upload_digest(&self.path, self.expected.length)
            .await?;
        Ok(length == self.expected.length && hash == digest(&self.expected.sha256))
    }
}

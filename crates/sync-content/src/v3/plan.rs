//! Build one upload plan from a verified earlier revision and a new scan.
//! Keep just one page of records and at most MAX_PAGES descriptors here.
//! The host owns the lookup index and journals page decisions as they arrive.
//! Discard all provisional state on any error.
mod scan;
pub use scan::{Scan, partition_window, read_window};

use super::{
    Block, Digest, FileDigest, Id, KeyVersion, MAX_BLOCK, MAX_BLOCKS, MAX_INLINE, MIN_BLOCK,
    Manifest, Members, PAGE_SIZE, Page, PageDescriptor, partition::Summary,
};
use crate::ContentRef;
use std::collections::{BTreeMap, HashMap};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scope {
    pub vault: Id,
    pub entry: Id,
    pub key_version: KeyVersion,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Origin {
    /// Reuse the immutable ciphertext, even at another offset.
    Verified,
    /// Encrypt once and retain the ID for all occurrences and retries.
    Fresh,
    /// Another occurrence of a fresh block in this plan. The first
    /// occurrence owns encryption, even when it was on another page.
    Repeated,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Assignment {
    pub block: Block,
    pub origin: Origin,
}

/// Fresh scratch index per plan. Disk implementations can index verified
/// records and deduplicate across page boundaries without retaining them.
/// An ID reserved for a page or manifest has no block assignment.
#[allow(async_fn_in_trait)]
pub trait Index {
    type Error;
    async fn is_empty(&mut self) -> Result<bool, Self::Error>;
    async fn find(&mut self, file: FileDigest) -> Result<Option<Assignment>, Self::Error>;
    /// Reject duplicate IDs, except identical verified block records.
    async fn reserve(&mut self, id: Id, block: Option<Assignment>) -> Result<(), Self::Error>;

    /// Hosts with asynchronous storage can reserve one page per transaction.
    async fn verified(&mut self, records: &[Block]) -> Result<(), Self::Error> {
        for &block in records {
            self.reserve(
                block.id,
                Some(Assignment {
                    block,
                    origin: Origin::Verified,
                }),
            )
            .await?;
        }
        Ok(())
    }
}

/// Explicitly bounded option for small files and hosts without disk scratch.
#[derive(Default)]
pub struct MemoryIndex {
    ids: HashMap<Id, Option<Assignment>>,
    files: HashMap<FileDigest, Id>,
}

impl MemoryIndex {
    pub const CAPACITY: usize = 8192;
}

impl Index for MemoryIndex {
    type Error = &'static str;
    async fn is_empty(&mut self) -> Result<bool, Self::Error> {
        Ok(self.ids.is_empty())
    }
    async fn find(&mut self, file: FileDigest) -> Result<Option<Assignment>, Self::Error> {
        Ok(self.files.get(&file).and_then(|id| self.ids[id]))
    }
    async fn reserve(&mut self, id: Id, block: Option<Assignment>) -> Result<(), Self::Error> {
        if block.is_some_and(|a| a.block.id != id) {
            return Err("Mismatched index ID");
        }
        if let Some(old) = self.ids.get(&id) {
            if *old == block && block.is_some_and(|b| b.origin == Origin::Verified) {
                return Ok(());
            }
            return Err("Conflicting v3 object ID");
        }
        if self.ids.len() >= Self::CAPACITY {
            return Err("Plan requires a disk index");
        }
        self.ids.insert(id, block);
        if let Some(assignment) = block {
            self.files
                .entry(assignment.block.file())
                .and_modify(|old| *old = (*old).min(id))
                .or_insert(id);
        }
        Ok(())
    }
}

pub struct PlannedPage {
    pub descriptor: PageDescriptor,
    pub origin: Origin,
    pub page: Page,
    /// Per occurrence, in the same order as page.records().
    pub blocks: Vec<Origin>,
}

pub enum Root {
    Block(Assignment),
    Manifest {
        id: Id,
        manifest: Manifest,
        /// Per direct member in manifest order, including repetitions.
        origins: Vec<Origin>,
    },
}

impl Root {
    pub fn reference(&self) -> ContentRef<Id> {
        match self {
            Self::Block(a) => ContentRef::Block(a.block.id),
            Self::Manifest { id, .. } => ContentRef::Manifest(*id),
        }
    }

    pub fn file(&self) -> FileDigest {
        match self {
            Self::Block(a) => a.block.file(),
            Self::Manifest { manifest, .. } => manifest.file(),
        }
    }
}

/// The host supplies cryptographically random UUIDs, independently of hashes.
/// Page IDs from the earlier manifest refer to already authenticated pages.
#[allow(async_fn_in_trait)]
pub trait Host {
    type Error: From<&'static str>;
    fn fresh_id(&mut self) -> Result<Id, Self::Error>;
    async fn load_page(&mut self, id: Id) -> Result<Page, Self::Error>;
    async fn stage_page(&mut self, page: PlannedPage) -> Result<(), Self::Error>;
}

pub enum Previous<'a> {
    Block(Block),
    Manifest(Id, &'a Manifest),
}

pub struct Builder<I, H> {
    scope: Scope,
    index: I,
    host: H,
    candidates: BTreeMap<Digest, Vec<Id>>,
    records: Vec<Assignment>,
    pages: Vec<PageDescriptor>,
    origins: Vec<Origin>,
    count: u32,
    length: u64,
    last_length: Option<u32>,
    interrupted: bool,
}

impl<I: Index, H: Host> Builder<I, H>
where
    H::Error: From<I::Error>,
{
    /// Start with an empty index. Supply only a verified revision with its
    /// original scope. Changing the vault, entry or key disables all reuse.
    pub async fn new(
        scope: Scope,
        index: I,
        host: H,
        previous: Option<(Scope, Previous<'_>)>,
    ) -> Result<Self, H::Error> {
        let mut builder = Self {
            scope,
            index,
            host,
            candidates: BTreeMap::new(),
            records: Vec::new(),
            pages: Vec::new(),
            origins: Vec::new(),
            count: 0,
            length: 0,
            last_length: None,
            interrupted: false,
        };
        if !builder.index.is_empty().await? {
            return Err("Expected a fresh plan index".into());
        }
        if let Some((source, root)) = previous
            && source == scope
        {
            builder.index_previous(root).await?;
        }
        Ok(builder)
    }

    async fn index_previous(&mut self, root: Previous<'_>) -> Result<(), H::Error> {
        let (id, manifest) = match root {
            Previous::Manifest(id, manifest) => (id, manifest),
            Previous::Block(block) => {
                if block.length > MAX_BLOCK as u32 {
                    return Err("Oversized previous block".into());
                }
                self.index.verified(&[block]).await?;
                return Ok(());
            }
        };
        if manifest.key_version() != self.scope.key_version {
            return Err("Wrong previous manifest key version".into());
        }
        self.index.reserve(id, None).await?;
        match manifest.members() {
            Members::Blocks(blocks) => self.index.verified(blocks).await?,
            Members::Pages(pages) => {
                for (i, descriptor) in pages.iter().enumerate() {
                    self.index.reserve(descriptor.id, None).await?;
                    let page = self.host.load_page(descriptor.id).await?;
                    manifest.check_page(i, &page)?;
                    self.index.verified(page.records()).await?;
                    self.candidates
                        .entry(descriptor.digest)
                        .or_default()
                        .push(descriptor.id);
                }
            }
        }
        Ok(())
    }

    async fn assign(&mut self, file: FileDigest) -> Result<Assignment, H::Error> {
        if let Some(mut assignment) = self.index.find(file).await? {
            if assignment.block.file() != file {
                return Err("Invalid block index match".into());
            }
            if assignment.origin == Origin::Fresh {
                assignment.origin = Origin::Repeated;
            }
            return Ok(assignment);
        }
        let id = self.host.fresh_id()?;
        let block = Block {
            id,
            length: file.length as u32,
            sha256: file.sha256,
        };
        let assignment = Assignment {
            block,
            origin: Origin::Fresh,
        };
        self.index.reserve(id, Some(assignment)).await?;
        Ok(assignment)
    }

    /// One call for each nonempty cut, in scan order. Never deduplicate
    /// occurrences when deciding whether to produce a direct root.
    pub async fn push(&mut self, file: FileDigest) -> Result<Assignment, H::Error> {
        if self.interrupted {
            return Err("Interrupted plan".into());
        }
        // Dropping a pending host future must also invalidate this plan.
        self.interrupted = true;
        if self.count >= MAX_BLOCKS as u32
            || !(1..=MAX_BLOCK as u64).contains(&file.length)
            || self.last_length.is_some_and(|n| n < MIN_BLOCK as u32)
        {
            return Err("Invalid partition boundary".into());
        }
        let assignment = self.assign(file).await?;
        self.count += 1;
        self.length += file.length;
        self.last_length = Some(assignment.block.length);
        self.records.push(assignment);
        if self.records.len() == PAGE_SIZE {
            self.flush().await?;
        }
        self.interrupted = false;
        Ok(assignment)
    }

    async fn flush(&mut self) -> Result<(), H::Error> {
        let page = Page::new(self.records.iter().map(|a| a.block).collect())?;
        let digest = page.digest();
        let mut reuse = None;
        if let Some(ids) = self.candidates.get_mut(&digest) {
            while let Some(id) = ids.pop() {
                if self.host.load_page(id).await? == page {
                    reuse = Some(id);
                    break;
                }
            }
        }
        let (id, origin) = if let Some(id) = reuse {
            (id, Origin::Verified)
        } else {
            let id = self.host.fresh_id()?;
            self.index.reserve(id, None).await?;
            (id, Origin::Fresh)
        };
        let count = self.records.len() as u32;
        let descriptor = PageDescriptor {
            id,
            digest,
            count,
            first_ordinal: (self.count - count).into(),
            first_offset: self.length - page.length(),
        };
        self.host
            .stage_page(PlannedPage {
                descriptor,
                origin,
                page,
                blocks: self.records.drain(..).map(|a| a.origin).collect(),
            })
            .await?;
        self.pages.push(descriptor);
        self.origins.push(origin);
        Ok(())
    }

    /// Publish the plan to the caller only after a successful scan. A new
    /// manifest always has a fresh ID, even if every page was reused.
    pub async fn finish(mut self, summary: Summary) -> Result<(Root, H), H::Error> {
        if self.interrupted || self.count != summary.cuts || self.length != summary.file.length {
            return Err("Incomplete partition plan".into());
        }
        let root = match self.count {
            0 if summary.file == FileDigest::of(&[]) => {
                Root::Block(self.assign(summary.file).await?)
            }
            0 => return Err("Wrong empty digest".into()),
            1 if self.records[0].block.file() == summary.file => Root::Block(self.records[0]),
            1 => return Err("Wrong direct digest".into()),
            count => {
                let members = if count as usize <= MAX_INLINE {
                    self.origins = self.records.iter().map(|a| a.origin).collect();
                    Members::Blocks(self.records.into_iter().map(|a| a.block).collect())
                } else {
                    if !self.records.is_empty() {
                        self.flush().await?;
                    }
                    Members::Pages(self.pages)
                };
                let manifest = Manifest::new(self.scope.key_version, summary.file, count, members)?;
                let id = self.host.fresh_id()?;
                self.index.reserve(id, None).await?;
                Root::Manifest {
                    id,
                    manifest,
                    origins: self.origins,
                }
            }
        };
        Ok((root, self.host))
    }
}

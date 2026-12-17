use super::*;
use sync_content::v3::{
    MAX_BLOCK,
    plan::{self, MemoryIndex, Previous, Scope},
};

/// A snapshot held from before planning through acknowledgement. Implementations
/// must reject a replacement of the named source even if its size is unchanged.
#[allow(async_fn_in_trait)]
pub trait Source {
    type Error;
    type Bytes: Bytes;
    async fn remember(&mut self, id: Id, page: Page) -> Result<(), Self::Error>;
    async fn plan(
        &mut self,
        scope: Scope,
        previous: Option<Previous<'_>>,
    ) -> Result<plan::Root, Self::Error>;
    async fn page(&self, id: Id) -> Result<PagePlan, Self::Error>;
    async fn read(&self, offset: u64, length: u32) -> Result<Self::Bytes, Self::Error>;
    async fn check(&self) -> Result<(), Self::Error>;
}

pub struct PagePlan {
    pub page: Page,
    pub origins: Vec<Origin>,
    /// New blocks declared by this page (lowest page UUID wins).
    pub creates: std::collections::BTreeSet<Id>,
}

/// Hosts with just the bounded direct reader can still encounter multiple
/// cuts in one window. Never use an unbounded whole-file read here.
pub struct Buffered<H: Host> {
    host: H,
    path: String,
    bytes: H::Bytes,
    expected: FileDigest,
}
impl<H: Host> Buffered<H> {
    pub async fn open(host: H, path: &str, expected: FileDigest) -> Result<Self, H::Error> {
        if expected.length > MAX_BLOCK as u64 {
            return Err(H::invalid("Streaming manifest source unavailable"));
        }
        let bytes = host.source(path).await?;
        if FileDigest::from_buffer(&bytes) != expected {
            return Err(H::invalid("Manifest source changed"));
        }
        Ok(Self {
            host,
            path: path.into(),
            bytes,
            expected,
        })
    }
}

struct Inline<'a, H>(&'a H);

impl<H: Host> plan::Host for Inline<'_, H>
where
    H::Error: From<&'static str>,
{
    type Error = H::Error;
    fn fresh_id(&mut self) -> Result<Id, H::Error> {
        self.0.uuid()
    }
    async fn load_page(&mut self, _: Id) -> Result<Page, H::Error> {
        Err(H::invalid("Expected inline base"))
    }
    async fn stage_page(&mut self, _: plan::PlannedPage) -> Result<(), H::Error> {
        Err(H::invalid("Expected inline plan"))
    }
}

impl<H: Host> Source for Buffered<H>
where
    H::Error: From<&'static str>,
{
    type Error = H::Error;
    type Bytes = H::Bytes;
    async fn remember(&mut self, _: Id, _: Page) -> Result<(), H::Error> {
        Err(H::invalid("Paged base requires streaming support"))
    }
    async fn plan(
        &mut self,
        scope: Scope,
        previous: Option<Previous<'_>>,
    ) -> Result<plan::Root, H::Error> {
        let mut scan = plan::Scan::new(
            scope,
            MemoryIndex::default(),
            Inline(&self.host),
            previous.map(|p| (scope, p)),
            self.expected.length,
        )
        .await?;
        let mut scratch = [0; 16384];
        for offset in (0..self.bytes.len()).step_by(scratch.len()) {
            let n = scratch.len().min(self.bytes.len() - offset);
            self.bytes.read(offset, &mut scratch[..n]);
            scan.push(&scratch[..n]).await?;
        }
        self.check().await?;
        Ok(scan.finish().await?.0)
    }
    async fn page(&self, _: Id) -> Result<PagePlan, H::Error> {
        Err(H::invalid("Expected inline plan"))
    }
    async fn read(&self, offset: u64, length: u32) -> Result<H::Bytes, H::Error> {
        if offset
            .checked_add(length.into())
            .is_none_or(|n| n > self.expected.length)
        {
            return Err(H::invalid("Invalid block range"));
        }
        let mut bytes = vec![0; length as usize];
        self.bytes.read(offset as usize, &mut bytes);
        Ok(H::Bytes::from_vec(bytes))
    }
    async fn check(&self) -> Result<(), H::Error> {
        if FileDigest::from_buffer(&self.host.source(&self.path).await?) != self.expected {
            return Err(H::invalid("Manifest source changed"));
        }
        Ok(())
    }
}

//! Private staging for authenticated blocks. Drop discards the attempt.
//! Publication is conditional even after the complete file digest matches.
use super::*;
use sync_content::v3::MAX_BLOCK;

/// The manifest sink is independent of the local reader. Private stages
/// explicitly declare which publication operations they can complete.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sink {
    Buffered,
    Private { create: bool, replace: bool },
}

/// All operations default to unavailable. The writer must still check
/// ownership, destination absence or the exact base at publication.
#[derive(Clone, Copy, Debug, Default)]
pub struct Writes {
    pub create: bool,
    pub replace_text: bool,
    pub manifest: Option<Sink>,
    pub rename: bool,
    pub remove: bool,
}

impl Writes {
    pub(in crate::application::blocks) fn installs(
        self,
        path: &str,
        reference: Option<ContentRef<Id>>,
        length: u64,
        previous: Option<u64>,
        reader: Option<Reader>,
    ) -> bool {
        if let Some(old) = previous
            && !reader.is_some_and(|r| r.verifies(old))
        {
            return false;
        }
        match reference {
            Some(ContentRef::Manifest(_) | ContentRef::WholeV2(_)) => match self.manifest {
                Some(Sink::Private { create, replace }) => {
                    return if previous.is_some() { replace } else { create };
                }
                Some(Sink::Buffered) => {}
                None => return false,
            },
            Some(ContentRef::Block(_)) => {}
            _ => return false,
        }
        length <= MAX_BLOCK as u64
            && reader.is_some_and(|reader| reader.verifies(length))
            && match previous {
                None => self.create,
                Some(old) => {
                    old <= MAX_BLOCK as u64 && self.replace_text && rules::auto_merge(path)
                }
            }
    }
}

#[allow(async_fn_in_trait)]
pub trait Stage<H: Host>: Sized {
    /// Check repeated IDs across pages without retaining the entire index in memory.
    async fn index(self, records: &[Block]) -> Result<Self, H::Error>;
    async fn append(self, bytes: H::Bytes) -> Result<Self, H::Error>;
    async fn publish(
        self,
        host: &H,
        path: &str,
        expected: Option<&str>,
        operation: Id,
    ) -> Result<bool, H::Error>;
}

/// Hosts lacking a private streaming sink can only accept an inline file
/// that fits in one bounded window.
pub trait DownloadBuffer: Bytes {
    fn allocate(length: usize) -> Self;
    fn copy_at(&mut self, start: usize, bytes: Self);
}
impl DownloadBuffer for Vec<u8> {
    fn allocate(length: usize) -> Self {
        vec![0; length]
    }
    fn copy_at(&mut self, start: usize, bytes: Self) {
        self[start..start + bytes.len()].copy_from_slice(&bytes);
    }
}

pub struct BufferedDownload<B> {
    bytes: B,
    filled: usize,
    hold: Hold,
}
impl<B: DownloadBuffer + 'static> BufferedDownload<B> {
    pub(in crate::application::blocks) fn complete(bytes: B, hold: Hold) -> Self {
        Self {
            filled: bytes.len(),
            bytes,
            hold,
        }
    }
    pub fn new<H: Host<Bytes = B>>(grant: &Grant<H>, file: FileDigest) -> Result<Self, H::Error> {
        if file.length > MAX_BLOCK as u64 {
            return Err(H::invalid("Streaming manifest installation unavailable"));
        }
        let buffer = grant.allocate(file.length, || Ok(B::allocate(file.length as usize)))?;
        let (bytes, hold) = buffer.into_parts();
        Ok(Self {
            bytes,
            filled: 0,
            hold,
        })
    }
}

impl<H: Host> Stage<H> for BufferedDownload<H::Bytes>
where
    H::Bytes: DownloadBuffer,
{
    async fn index(self, _: &[Block]) -> Result<Self, H::Error> {
        Err(H::invalid("Paged downloads require a streaming sink"))
    }
    async fn append(mut self, bytes: H::Bytes) -> Result<Self, H::Error> {
        let start = self.filled;
        if bytes.len() > self.bytes.len() - start {
            return Err(H::invalid("Oversized manifest stage"));
        }
        self.filled += bytes.len();
        self.bytes.copy_at(start, bytes);
        Ok(self)
    }
    async fn publish(
        self,
        host: &H,
        path: &str,
        expected: Option<&str>,
        operation: Id,
    ) -> Result<bool, H::Error> {
        if self.filled != self.bytes.len() {
            return Err(H::invalid("Incomplete download"));
        }
        let bytes = self.bytes;
        let writer = host.writer();
        let result = if let Some(hash) = expected {
            if !rules::auto_merge(path) {
                return Err(H::invalid("Conditional binary replacement unavailable"));
            }
            let current = host.source(path).await?;
            let writes = host.writes(path);
            if !writes.replace_text
                || writes.manifest != Some(Sink::Buffered)
                || !host
                    .reader()
                    .is_some_and(|r| r.verifies(current.len() as u64))
            {
                return Ok(false);
            }
            if digest(&FileDigest::from_buffer(&current).sha256) != hash
                || !host.comparable(path, &current)?
            {
                return Ok(false);
            }
            let text = H::Writer::decode(&bytes)
                .ok_or_else(|| H::invalid("Binary replacement unavailable"))?;
            host.budget().check()?;
            if host.session(path, false)?.protocol != SyncProtocol::V3 {
                return Err(H::invalid("Expected v3 block session"));
            }
            writer
                .replace_held(path, &vault::Expected::Bytes(&current), &text, self.hold)
                .await?
        } else {
            writer
                .create_held(path, &bytes, &operation.to_string(), self.hold)
                .await?
        };
        Ok(result == Some(true))
    }
}

impl<H: Host> WholeStage<H> for BufferedDownload<H::Bytes> {
    async fn visit(
        self,
        mut consume: impl FnMut(&[u8]) -> Result<(), H::Error>,
    ) -> Result<(), H::Error> {
        let mut scratch = vec![0; self.filled.min(64 * 1024)];
        let mut offset = 0;
        while offset < self.filled {
            let size = scratch.len().min(self.filled - offset);
            self.bytes.read(offset, &mut scratch[..size]);
            consume(&scratch[..size])?;
            offset += size;
        }
        Ok(())
    }
}

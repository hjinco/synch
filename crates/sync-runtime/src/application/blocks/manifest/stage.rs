//! Private staging for authenticated blocks. Drop discards the attempt.
//! Publication is conditional even after the complete file digest matches.
use super::*;
use sync_content::v3::MAX_BLOCK;

#[allow(async_fn_in_trait)]
pub trait Stage<H: Host>: Sized {
    /// Check repeated IDs across pages without retaining the entire index in memory.
    async fn index(&mut self, records: &[Block]) -> Result<(), H::Error>;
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
    async fn index(&mut self, _: &[Block]) -> Result<(), H::Error> {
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
            if digest(&FileDigest::from_buffer(&current).sha256) != hash
                || !host.comparable(path, &current)?
            {
                return Err(H::invalid("Changed manifest destination"));
            }
            let text = H::Writer::decode(&bytes)
                .ok_or_else(|| H::invalid("Binary replacement unavailable"))?;
            host.budget().check()?;
            host.session(path, false)?;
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

//! Private staging for authenticated blocks. Drop discards the attempt.
//! Publication is conditional even after the complete file digest matches.
use super::*;
use std::collections::BTreeMap;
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
    pub replace_binary: bool,
    pub manifest: Option<Sink>,
    pub rename: bool,
    pub remove: bool,
}

impl Writes {
    pub(in crate::transfer::v3) fn direct_text(
        path: &str,
        old: u64,
        reader: Option<Reader>,
    ) -> bool {
        // Direct text replacement reads the original as a single block on native hosts.
        rules::supports_text_replacement(path)
            && (matches!(reader, Some(Reader::Snapshot { .. })) || old <= MAX_BLOCK as u64)
    }

    pub(in crate::transfer::v3) fn installs(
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
            Some(ContentRef::Block(_)) if length <= MAX_BLOCK as u64 => {}
            _ => return false,
        }
        if !reader.is_some_and(|r| r.verifies(length)) {
            return false;
        }
        match previous {
            None => self.create,
            Some(old) if rules::supports_text_replacement(path) => {
                if Self::direct_text(path, old, reader) {
                    self.replace_text
                } else {
                    matches!(self.manifest, Some(Sink::Private { replace: true, .. }))
                }
            }
            Some(_) => {
                self.replace_binary
                    && matches!(
                        self.manifest,
                        Some(Sink::Buffered | Sink::Private { replace: true, .. })
                    )
            }
        }
    }
}

#[allow(async_fn_in_trait)]
pub trait Stage<H: FileTarget>: Sized {
    /// Check repeated IDs across pages without retaining the entire index in memory.
    async fn index(self, records: &[Block]) -> Result<Self, H::Error>;
    async fn append(self, bytes: H::Bytes) -> Result<Self, H::Error>;
    /// Await the journal after preparing the output and before any vault write.
    /// If the operation is no longer supported, return false without writing.
    async fn publish(
        self,
        host: &H,
        path: &str,
        expected: Option<&str>,
        operation: Id,
        journal: impl Future<Output = Result<bool, H::Error>>,
    ) -> Result<bool, H::Error>;
}

/// Allocate the complete output once, after the peak has been admitted.
pub trait DownloadBuffer: Bytes {
    fn allocate(length: usize) -> Option<Self>;
    fn copy_at(&mut self, start: usize, bytes: Self);
}
impl DownloadBuffer for Vec<u8> {
    fn allocate(length: usize) -> Option<Self> {
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(length).ok()?;
        bytes.resize(length, 0);
        Some(bytes)
    }
    fn copy_at(&mut self, start: usize, bytes: Self) {
        self[start..start + bytes.len()].copy_from_slice(&bytes);
    }
}

pub struct BufferedDownload<B> {
    bytes: B,
    filled: usize,
    index: BTreeMap<Id, Block>,
    hold: Hold,
}
impl<B: DownloadBuffer + 'static> BufferedDownload<B> {
    pub(in crate::transfer::v3) fn complete(bytes: B, hold: Hold) -> Self {
        Self {
            filled: bytes.len(),
            index: BTreeMap::new(),
            bytes,
            hold,
        }
    }
    pub fn new<H: FileTarget<Bytes = B>>(
        grant: &Grant<H>,
        file: FileDigest,
    ) -> Result<Self, H::Error> {
        let length =
            u32::try_from(file.length).map_err(|_| H::invalid("Manifest exceeds buffer range"))?;
        let buffer = grant.allocate(file.length, || {
            B::allocate(length as usize).ok_or_else(H::buffer_unavailable)
        })?;
        let (bytes, hold) = buffer.into_parts();
        Ok(Self {
            bytes,
            filled: 0,
            index: BTreeMap::new(),
            hold,
        })
    }
}

impl<H: FileTarget> Stage<H> for BufferedDownload<H::Bytes>
where
    H::Bytes: DownloadBuffer,
{
    async fn index(mut self, records: &[Block]) -> Result<Self, H::Error> {
        // Authenticated pages enforce the minimum cut except at EOF.
        // A u32 snapshot therefore needs at most 4096 distinct records.
        let max = self.bytes.len().div_ceil(sync_content::v3::MIN_BLOCK);
        for &block in records {
            if self
                .index
                .insert(block.id, block)
                .is_some_and(|old| old != block)
                || self.index.len() > max
            {
                return Err(H::invalid("Invalid cross-page block index"));
            }
        }
        Ok(self)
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
        journal: impl Future<Output = Result<bool, H::Error>>,
    ) -> Result<bool, H::Error> {
        if self.filled != self.bytes.len() {
            return Err(H::invalid("Incomplete download"));
        }
        drop(self.index);
        let bytes = self.bytes;
        let writer = host.writer();
        let result = if let Some(hash) = expected {
            let managed = host.config_path(path)? == rules::ConfigPath::Enabled;
            let binary = !managed && !rules::supports_text_replacement(path);
            if !host.fits_verification(path).await? {
                return Ok(false);
            }
            let current = host.source(path).await?;
            let writes = host.writes(path);
            if (binary && !writes.replace_binary)
                || (!managed && !binary && !writes.replace_text)
                || writes.manifest != Some(Sink::Buffered)
                || !host
                    .reader()
                    .is_some_and(|r| r.verifies(current.len() as u64))
            {
                return Ok(false);
            }
            if digest(&FileDigest::from_buffer(&current).sha256) != hash {
                return Ok(false);
            }
            let comparison = if binary {
                None
            } else {
                host.comparison(path, &current)?
            };
            let text = if comparison.is_none() {
                if !managed && !binary {
                    return Ok(false);
                }
                None
            } else if managed {
                H::Writer::decode(&bytes)
            } else {
                Some(H::decode_replacement(&bytes)?)
            };
            if !journal.await? {
                return Ok(false);
            }
            host.budget().check()?;
            if host.session(path, Direction::Download)?.protocol != SyncProtocol::V3 {
                return Err(H::invalid("Expected v3 block session"));
            }
            match (comparison, text) {
                (Some(comparison), Some(text)) if writes.replace_text => {
                    writer
                        .replace_held(path, &comparison.expected(&current), &text, self.hold)
                        .await?
                }
                _ if (managed || binary) && writes.replace_binary => {
                    let limit =
                        u32::try_from(current.len()).map_err(|_| H::buffer_unavailable())?;
                    drop(current);
                    writer
                        .replace_binary_held(
                            path,
                            hash,
                            &bytes,
                            &operation.to_string(),
                            limit,
                            self.hold,
                        )
                        .await?
                }
                _ => return Ok(false),
            }
        } else {
            if !journal.await? {
                return Ok(false);
            }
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

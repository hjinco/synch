//! Partition v1. An input fragment is never an EOF signal. Keep the last
//! full window until another byte arrives or the host confirms EOF.
use super::{FileDigest, MAX_BLOCK, MAX_BLOCKS, MAX_FILE, MIN_BLOCK, TARGET_BLOCK};
use crate::stream::{SequentialSource, read_chunks};
use fastcdc::v2020::{FastCDC, Normalization};
use sha2::{Digest as _, Sha256};

#[derive(Clone, Default)]
pub struct Checkpoint {
    hash: Sha256,
    length: u64,
    cuts: u32,
}

impl Checkpoint {
    pub fn offset(&self) -> u64 {
        self.length
    }
    pub fn cuts(&self) -> u32 {
        self.cuts
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Summary {
    pub file: FileDigest,
    /// Zero for verified empty input. The writer emits one authenticated
    /// empty block in that case, without inventing an empty FastCDC cut.
    pub cuts: u32,
}

pub struct Cut<'a> {
    pub offset: u64,
    pub bytes: &'a [u8],
    pub digest: FileDigest,
}

#[derive(Default)]
pub struct Partitioner {
    committed: Checkpoint,
    snapshot: Option<FileDigest>,
    window: Vec<u8>,
    consumed: usize,
}

impl Partitioner {
    /// Scans know the admitted length. Allocate once to avoid holding both
    /// the old and the new allocation while growing the partition window.
    pub(super) fn with_window(capacity: usize) -> Self {
        Self {
            window: Vec::with_capacity(capacity),
            ..Self::default()
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.committed.length == 0 && self.window.is_empty()
    }

    // Only used by an uninterrupted plan over a privately owned buffer.
    pub(super) fn use_snapshot(&mut self, file: FileDigest) {
        self.snapshot = Some(file);
    }

    /// Resume only with the same verified source positioned at offset().
    /// Speculative bytes beyond the last cut are deliberately discarded.
    pub fn resume(committed: Checkpoint) -> Self {
        Self {
            committed,
            ..Self::default()
        }
    }

    pub fn checkpoint(&self) -> Checkpoint {
        self.committed.clone()
    }

    fn compact(&mut self) {
        if self.consumed != 0 {
            self.window.copy_within(self.consumed.., 0);
            self.window.truncate(self.window.len() - self.consumed);
            self.consumed = 0;
        }
    }

    /// Drain each fragment by calling again while input is nonempty.
    /// Each cut borrows the window until the next call.
    pub fn push(&mut self, input: &mut &[u8]) -> Result<Option<Cut<'_>>, &'static str> {
        self.compact();
        let take = input.len().min(MAX_BLOCK - self.window.len());
        let (fragment, rest) = input.split_at(take);
        // Vec's geometric growth from an arbitrary host fragment could
        // otherwise allocate almost twice the maximum block size.
        let filled = self.window.len() + take;
        if filled > self.window.capacity() {
            self.window
                .reserve_exact(filled.next_power_of_two() - self.window.len());
        }
        self.window.extend_from_slice(fragment);
        *input = rest;
        if rest.is_empty() {
            return Ok(None);
        }
        self.cut().map(Some)
    }

    fn cut(&mut self) -> Result<Cut<'_>, &'static str> {
        if self.committed.cuts >= MAX_BLOCKS as u32 {
            return Err("Too many block occurrences");
        }
        let cut = FastCDC::with_level_and_seed(
            &self.window,
            MIN_BLOCK,
            TARGET_BLOCK,
            MAX_BLOCK,
            Normalization::Level1,
            0,
        )
        .next()
        .expect("nonempty window");
        let bytes = &self.window[..cut.length];
        let offset = self.committed.length;
        if self.snapshot.is_none() {
            self.committed.hash.update(bytes);
        }
        self.committed.length += cut.length as u64;
        self.committed.cuts += 1;
        self.consumed = cut.length;
        Ok(Cut {
            offset,
            bytes,
            digest: self
                .snapshot
                .filter(|file| offset == 0 && file.length == cut.length as u64)
                .unwrap_or_else(|| FileDigest::of(bytes)),
        })
    }

    /// Only after the final identity check and a successful EOF probe.
    /// No additional input can follow a possibly short final cut.
    pub fn finish<E>(
        mut self,
        mut emit: impl FnMut(Cut<'_>) -> Result<(), E>,
        invalid: impl Fn(&'static str) -> E,
    ) -> Result<Summary, E> {
        self.compact();
        while !self.window.is_empty() {
            emit(self.cut().map_err(&invalid)?)?;
            self.compact();
        }
        Ok(Summary {
            file: self.snapshot.unwrap_or_else(|| FileDigest {
                length: self.committed.length,
                sha256: self.committed.hash.finalize().into(),
            }),
            cuts: self.committed.cuts,
        })
    }
}

/// The direct writer must still run FastCDC. Even a file smaller than the
/// maximum window may need a manifest. Empty input is a direct block.
pub fn single_block(bytes: &impl sync_platform::Bytes) -> Result<FileDigest, &'static str> {
    direct_digest(bytes)?.ok_or("Manifest required")
}

/// A bounded snapshot can still contain multiple FastCDC cuts.
pub fn direct_digest(
    bytes: &impl sync_platform::Bytes,
) -> Result<Option<FileDigest>, &'static str> {
    if bytes.len() <= MIN_BLOCK {
        return Ok(Some(FileDigest::from_buffer(bytes)));
    }
    if bytes.len() > MAX_BLOCK {
        return Ok(None);
    }
    let mut partitioner = Partitioner::default();
    let mut scratch = [0; 16 * 1024];
    for offset in (0..bytes.len()).step_by(scratch.len()) {
        let n = scratch.len().min(bytes.len() - offset);
        bytes.read(offset, &mut scratch[..n]);
        partitioner.push(&mut &scratch[..n])?;
    }
    let summary = partitioner.finish(|_| Ok(()), |e| e)?;
    Ok((summary.cuts <= 1).then_some(summary.file))
}

/// Drive the same partitioner from a synchronous snapshot. The callback
/// stages provisional records only. Discard the plan if this returns Err.
pub fn scan<S: SequentialSource>(
    source: &mut S,
    mut emit: impl FnMut(Cut<'_>) -> Result<(), S::Error>,
) -> Result<Summary, S::Error> {
    if source.length() > MAX_FILE {
        return Err(S::invalid("File exceeds manifest capacity"));
    }
    let mut partitioner = Partitioner::default();
    let mut scratch = [0u8; 64 * 1024];
    read_chunks(source, &mut scratch, |mut bytes| {
        while !bytes.is_empty() {
            if let Some(cut) = partitioner.push(&mut bytes).map_err(S::invalid)? {
                emit(cut)?;
            }
        }
        Ok(())
    })?;
    partitioner.finish(emit, S::invalid)
}

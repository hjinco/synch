//! Stream a single snapshot through the partitioner and plan builder.
//! A scan owns its provisional state and cannot be reused after failure.
use super::{Builder, Host, Index, Previous, Root, Scope};
use crate::v3::{
    FileDigest, MAX_BLOCK, MAX_FILE, MIN_BLOCK,
    partition::{Partitioner, Summary},
};
use sha2::{Digest as _, Sha256};

/// Maximum read-ahead, including the byte that distinguishes EOF from
/// another fragment. A short read never closes the scan.
pub fn read_window(length: u64) -> usize {
    length.min(MIN_BLOCK as u64) as usize + 1
}

/// The partitioner rounds its reusable window up to a power of two.
/// At or below the minimum cut the file digest is also the block digest.
pub fn partition_window(length: u64) -> usize {
    if length <= MIN_BLOCK as u64 {
        0
    } else {
        (length.min(MAX_BLOCK as u64) as usize).next_power_of_two()
    }
}

enum Input {
    Direct { hash: Sha256, length: u64 },
    Partitioned(Partitioner),
}

pub struct Scan<I, H> {
    builder: Builder<I, H>,
    input: Input,
    remaining: Option<u64>,
}

impl<I: Index, H: Host> Scan<I, H>
where
    H::Error: From<I::Error>,
{
    pub async fn new(
        scope: Scope,
        index: I,
        host: H,
        previous: Option<(Scope, Previous<'_>)>,
        length: u64,
    ) -> Result<Self, H::Error> {
        if length > MAX_FILE {
            return Err("File exceeds manifest capacity".into());
        }
        Ok(Self {
            builder: Builder::new(scope, index, host, previous).await?,
            input: if length <= MIN_BLOCK as u64 {
                Input::Direct {
                    hash: Sha256::new(),
                    length,
                }
            } else {
                Input::Partitioned(Partitioner::with_window(partition_window(length)))
            },
            remaining: Some(length),
        })
    }

    /// Consume the exact snapshot that supplied the optional whole-file
    /// digest. A caller cannot append different fragments or resume a
    /// partially observed checkpoint after adopting that digest.
    pub async fn snapshot(
        mut self,
        bytes: &impl sync_platform::Bytes,
        yield_now: impl AsyncFn() -> Result<(), H::Error>,
    ) -> Result<(Root, H), H::Error> {
        let length = bytes.len() as u64;
        if self.remaining != Some(length) {
            return Err("Snapshot length changed".into());
        }
        if let Some(sha256) = bytes.snapshot_sha256() {
            let file = FileDigest { length, sha256 };
            match &mut self.input {
                Input::Direct { length: total, .. } if *total == length => {
                    return Self::finish_direct(self.builder, file).await;
                }
                Input::Partitioned(partitioner) if partitioner.is_empty() => {
                    partitioner.use_snapshot(file)
                }
                _ => return Err("Snapshot scan already started".into()),
            }
        }
        let mut scratch = [0; 16384];
        for offset in (0..bytes.len()).step_by(scratch.len()) {
            if offset > 0 && offset % (1024 * 1024) == 0 {
                yield_now().await?;
            }
            let n = scratch.len().min(bytes.len() - offset);
            bytes.read(offset, &mut scratch[..n]);
            self.push(&scratch[..n]).await?;
        }
        self.finish().await
    }

    async fn finish_direct(
        mut builder: Builder<I, H>,
        file: FileDigest,
    ) -> Result<(Root, H), H::Error> {
        if file.length != 0 {
            builder.push(file).await?;
        }
        builder
            .finish(Summary {
                file,
                cuts: u32::from(file.length != 0),
            })
            .await
    }

    /// The host may choose any fragment size. A failed or cancelled await
    /// leaves remaining unset, invalidating both further input and finish.
    pub async fn push(&mut self, mut input: &[u8]) -> Result<(), H::Error> {
        let remaining = self
            .remaining
            .take()
            .ok_or("Interrupted scan")?
            .checked_sub(input.len() as u64)
            .ok_or("Source grew during scan")?;
        match &mut self.input {
            Input::Direct { hash, .. } => hash.update(input),
            Input::Partitioned(partitioner) => {
                while !input.is_empty() {
                    if let Some(cut) = partitioner.push(&mut input)? {
                        self.builder.push(cut.digest).await?;
                    }
                }
            }
        }
        self.remaining = Some(remaining);
        Ok(())
    }

    /// Call only after a successful EOF probe and snapshot identity check.
    /// The remaining window contains at most eight cut digests. Drop the
    /// window before awaiting disk work for those cuts.
    pub async fn finish(mut self) -> Result<(Root, H), H::Error> {
        if self.remaining != Some(0) {
            return Err("Interrupted or incomplete scan".into());
        }
        let partitioner = match self.input {
            Input::Partitioned(partitioner) => partitioner,
            Input::Direct { hash, length } => {
                let file = FileDigest {
                    length,
                    sha256: hash.finalize().into(),
                };
                return Self::finish_direct(self.builder, file).await;
            }
        };
        let mut tail = Vec::new();
        let summary = partitioner.finish(
            |cut| {
                tail.push(cut.digest);
                Ok(())
            },
            |e| e,
        )?;
        for digest in tail {
            self.builder.push(digest).await?;
        }
        self.builder.finish(summary).await
    }
}

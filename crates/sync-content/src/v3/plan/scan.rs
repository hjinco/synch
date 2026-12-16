//! Stream a single snapshot through the partitioner and plan builder.
//! A scan owns its provisional state and cannot be reused after failure.
use super::{Builder, Host, Index, Previous, Root, Scope};
use crate::v3::{MAX_FILE, partition::Partitioner};

pub struct Scan<I, H> {
    builder: Builder<I, H>,
    partitioner: Partitioner,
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
            partitioner: Partitioner::default(),
            remaining: Some(length),
        })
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
        while !input.is_empty() {
            if let Some(cut) = self.partitioner.push(&mut input)? {
                self.builder.push(cut.digest).await?;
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
        let mut tail = Vec::new();
        let summary = self.partitioner.finish(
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

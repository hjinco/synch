//! A staged write consumes verified content and publishes it at most once.
//! Whole-buffer hosts can defer the write with [`BufferedWrite`]. Streaming
//! hosts implement [`Staging`] to prepare a private file in bounded windows.
use std::{num::NonZeroUsize, ops::Range};
use sync_content::blob::VerifiedContent;
use sync_platform::Bytes;

pub enum Publish<'a> {
    /// Preserve any local file that claimed the destination during staging.
    Create(&'a str),
    /// The caller owns the replica or has checked the v2 local snapshot.
    Overwrite,
}

/// A single prepared write bound to its destination. Dropping it must
/// discard temporary data. A declined create must never retry as overwrite.
#[allow(async_fn_in_trait)]
pub trait StagedWrite {
    type Error;
    async fn publish(self, mode: Publish<'_>) -> Result<bool, Self::Error>;
}

/// A whole-buffer host can defer both write primitives until installation.
/// Keep the verified bytes borrowed and execute only the selected primitive.
pub struct BufferedWrite<'a, B, C, W> {
    pub content: &'a VerifiedContent<B>,
    pub create: C,
    pub overwrite: W,
}

impl<'a, B, C, W, E> StagedWrite for BufferedWrite<'a, B, C, W>
where
    C: AsyncFnOnce(&'a B, &str) -> Result<bool, E>,
    W: AsyncFnOnce(&'a B) -> Result<(), E>,
{
    type Error = E;
    async fn publish(self, mode: Publish<'_>) -> Result<bool, E> {
        let bytes = self.content.bytes();
        match mode {
            Publish::Create(operation) => (self.create)(bytes, operation).await,
            Publish::Overwrite => {
                (self.overwrite)(bytes).await?;
                Ok(true)
            }
        }
    }
}

/// A window of authenticated, digest-checked content. Only the driver makes
/// these windows, in order, without copying the host buffer.
pub struct VerifiedChunk<'a, B> {
    content: &'a VerifiedContent<B>,
    range: Range<usize>,
}

impl<'a, B> VerifiedChunk<'a, B> {
    /// Hosts can borrow a slice or form a view of their own byte buffer.
    pub fn into_parts(self) -> (&'a B, Range<usize>) {
        (self.content.bytes(), self.range)
    }
}

/// An unpublished destination. Consume the stage on every operation so a
/// partial failure cannot be retried or published. Dropping the stage, even
/// during an append or finish, must discard it. Check the expected length
/// and flush before returning a publishable write.
#[allow(async_fn_in_trait)]
pub trait Staging: Sized {
    type Error;
    type Bytes: Bytes;
    type Ready: StagedWrite<Error = Self::Error>;
    async fn append(self, chunk: VerifiedChunk<'_, Self::Bytes>) -> Result<Self, Self::Error>;
    async fn finish(self) -> Result<Self::Ready, Self::Error>;
}

/// V2 authenticates a whole file before staging it. Bound the size of each
/// append and keep at most one in flight. Empty files still need a finish.
pub async fn stage_verified_chunks<S: Staging>(
    mut stage: S,
    content: &VerifiedContent<S::Bytes>,
    window: NonZeroUsize,
) -> Result<S::Ready, S::Error> {
    let len = content.bytes().len();
    let mut start = 0usize;
    while start < len {
        let end = start.saturating_add(window.get()).min(len);
        stage = stage
            .append(VerifiedChunk {
                content,
                range: start..end,
            })
            .await?;
        start = end;
    }
    stage.finish().await
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;

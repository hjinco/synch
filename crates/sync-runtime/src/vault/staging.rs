//! Optional incremental writes. Whole-buffer hosts keep the default
//! `Writer::stage_verified` path and do not need this capability.
use super::StagedWrite;
use crate::blob::VerifiedContent;
use std::{num::NonZeroUsize, ops::Range};
use sync_platform::Bytes;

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

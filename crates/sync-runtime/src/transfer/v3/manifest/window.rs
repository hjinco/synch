//! A bounded set of independently charged preparations with a single,
//! ordered consumer. Never publish, journal or send from a preparation.
use super::*;
use futures_util::stream::{FuturesOrdered, StreamExt};
use std::{collections::VecDeque, future::poll_fn, pin::pin, task::Poll};
use sync_scheduler::blocks::{Admission, Window};

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    fn spare_block(
        &self,
        window: Window<'_>,
        block: Block,
        at: f64,
    ) -> Result<Option<Self>, H::Error> {
        let Some(parent) = &self.pipeline else {
            return Ok(None);
        };
        let cost = pricing::block_cost(block.length);
        let reserved = match window {
            Window::Upload { .. } => {
                let send = u64::from(block.length) + OVERHEAD as u64;
                parent.try_block(cost - send, send)?
            }
            Window::Download => parent.try_download(cost, at)?,
        };
        let Some(pipeline) = reserved else {
            return Ok(None);
        };
        let grant = pipeline.reservation().clone();
        Ok(Some(Self {
            host: self.host.for_grant(&grant),
            // Every lane must observe a sibling batch's quota stop, even
            // when the body was prepared before the stop arrived.
            batches: self.batches.clone(),
            note_queued: None,
            grant: Some(grant),
            pipeline: Some(pipeline),
            generation: self.generation,
            vault: self.vault,
            version: self.version,
            tables: self.tables,
            rejections: self.rejections,
            coordinator: self.coordinator,
        }))
    }

    pub(super) async fn ordered<I: Copy, V, A>(
        &self,
        window: Window<'_>,
        items: impl Iterator<Item = (Block, I)>,
        mut state: A,
        prepare: impl AsyncFn(&Self, Block, I, Admission) -> Result<V, H::Error>,
        mut consume: impl AsyncFnMut(A, &Self, V) -> Result<A, H::Error>,
    ) -> Result<A, H::Error> {
        let mut items = items.peekable();
        let mut pending = FuturesOrdered::new();
        let mut ready = VecDeque::new();
        let mut primary_free = true;
        let prepare = &prepare;
        loop {
            // Always keep the file reservation as one lane. Falling back
            // to it never waits for bytes held by another manifest.
            self.check_generation()?;
            while let Some(&(block, item)) = items.peek() {
                let count = pending.len() + ready.len();
                let size = u64::from(block.length) + OVERHEAD as u64;
                let at = self.host.now();
                let Some(slot) = self.host.budget().try_block_slot(window, count, size, at) else {
                    if count == 0 {
                        return Err(H::invalid("Unavailable manifest head"));
                    }
                    break;
                };
                let lane = if primary_free {
                    primary_free = false;
                    None
                } else if let Some(extra) = self.spare_block(window, block, at)? {
                    Some(extra)
                } else {
                    break;
                };
                items.next();
                pending.push_back(async move {
                    let admission = Admission {
                        at,
                        depth: count + 1,
                    };
                    let result =
                        prepare(lane.as_ref().unwrap_or(self), block, item, admission).await;
                    (lane, slot, result)
                });
            }
            let (lane, _slot, prepared) = match ready.pop_front() {
                Some(next) => next,
                None => match pending.next().await {
                    Some(next) => next,
                    None => return Ok(state),
                },
            };
            self.check_generation()?;
            let mut current = pin!(consume(state, lane.as_ref().unwrap_or(self), prepared?));
            state = poll_fn(|cx| {
                // A later error must never interrupt an uncertain PUT.
                // Keep even failed preparations ordered behind the head.
                if let Poll::Ready(result) = current.as_mut().poll(cx) {
                    return Poll::Ready(result);
                }
                while let Poll::Ready(Some(next)) = pending.poll_next_unpin(cx) {
                    ready.push_back(next);
                }
                Poll::Pending
            })
            .await?;
            if lane.is_none() {
                primary_free = true;
            }
        }
    }
}

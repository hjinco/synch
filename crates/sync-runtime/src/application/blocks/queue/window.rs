//! One owner drives the decision loop. Workers borrow the queue, so their
//! deliveries cannot outlive this drain, store watch, or set of path claims.
use super::*;
use futures_util::stream::FuturesUnordered;
use std::{cell::Cell, future::poll_fn, task::Poll};
use sync_core::scheduler::window::{Capacity, Delivery, Next, Pending, Window as Scheduler};

pub(super) trait Job {
    fn entry_id(&self) -> Result<Id, &'static str>;
    fn interactive(&self) -> bool {
        false
    }
}

enum Event<T> {
    Wake,
    Finished(Delivery, T),
    Flush,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(super) async fn run_window<J: Job, F: Future>(
        &self,
        direction: Direction,
        stop: &Cell<bool>,
        saves: Option<&crate::scheduler::SaveSignal>,
        mut pending: VecDeque<J>,
        start: impl Fn(J) -> F,
        mut observe: impl AsyncFnMut(Window<'_, J, F::Output>) -> Result<(), H::Error>,
    ) -> Result<(), H::Error> {
        let capacity = || Capacity {
            preparation: self.blocks.preparation_window(direction),
            committing: self.blocks.waiting_metadata(),
        };
        let mut scheduler = Scheduler::new(pending.len(), saves.is_some());
        let mut active = FuturesUnordered::new();
        let result = async {
            loop {
                if stop.get() {
                    scheduler.stop();
                }
                let event = match scheduler.next(capacity(), !pending.is_empty()) {
                    Next::Offer(slot) => {
                        self.check()?;
                        observe(Window::Admitting {
                            waiting: &mut pending,
                            slot,
                        })
                        .await?;
                        if stop.get()
                            || pending
                                .front()
                                .is_none_or(|job| !slot.accepts(job.interactive()))
                        {
                            scheduler.decline();
                            continue;
                        }
                        // Page reads, progress and save promotion can re-enter
                        // the host. Check the lifetime again before admission.
                        self.check()?;
                        let job = pending.pop_front().unwrap();
                        let entry = job.entry_id().map_err(H::invalid)?;
                        let delivery = scheduler
                            .admit(crate::engine::entry_id(entry), job.interactive())
                            .map_err(|_| H::invalid("Invalid v3 worker admission"))?;
                        let work = start(job);
                        active.push(async move { (delivery, work.await) });
                        continue;
                    }
                    Next::NoCapacity => return Err(H::invalid("No v3 worker capacity")),
                    Next::Done => return Ok(()),
                    Next::Flush => Event::Flush,
                    Next::Poll => {
                        poll_fn(|cx| {
                            if !stop.get() && saves.is_some_and(|signal| signal.changed(cx.waker()))
                            {
                                return Poll::Ready(Event::Wake);
                            }
                            let before = capacity();
                            match active.poll_next_unpin(cx) {
                                Poll::Ready(Some((key, result))) => {
                                    return Poll::Ready(Event::Finished(key, result));
                                }
                                Poll::Ready(None) => unreachable!("scheduler owns a live delivery"),
                                Poll::Pending => {}
                            }
                            if (pending.is_empty() || stop.get())
                                && let Some(batches) = &self.blocks.batches
                            {
                                batches.flush_tail(active.len());
                            }
                            match scheduler.pending(before, capacity(), !pending.is_empty()) {
                                Pending::Wait => Poll::Pending,
                                Pending::Recheck => Poll::Ready(Event::Wake),
                                Pending::Flush => Poll::Ready(Event::Flush),
                            }
                        })
                        .await
                    }
                };
                match event {
                    Event::Wake => scheduler.wake(),
                    Event::Flush => {
                        observe(Window::Flush).await?;
                        scheduler.flushed();
                    }
                    Event::Finished(delivery, output) if scheduler.complete(delivery) => {
                        let mut flush = false;
                        observe(Window::Finished(output, &mut flush)).await?;
                        if flush {
                            scheduler.request_flush();
                        }
                    }
                    Event::Finished(..) => {}
                }
            }
        }
        .await;

        // A host copy or commit can outlive a dropped future. Join admitted
        // work under the existing guards, without advancing past an error.
        if result.is_err() {
            stop.set(true);
            while !active.is_empty() {
                self.check()?;
                if let Some(batches) = &self.blocks.batches {
                    batches.flush_tail(active.len());
                }
                active.next().await;
            }
        }
        result
    }
}

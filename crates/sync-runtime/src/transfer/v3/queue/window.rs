//! One owner drives the decision loop. Workers borrow the queue, so their
//! deliveries cannot outlive this drain, store watch, or set of path claims.
use super::*;
use futures_util::stream::FuturesUnordered;
use std::{cell::Cell, future::poll_fn, task::Poll};
use sync_core::{
    planner::execution::{Command, Input},
    scheduler::window::Delivery,
};
use sync_scheduler::window::{self as dispatch, Capacity, Event, Next, Pending, Update};

use sync_trace::evidence::{
    Detail, Subject,
    push::{End, Window as RecordedWindow},
};

// Dropping the whole drain does not imply success or failure of any
// one in-flight file operation. Its final receipt may never arrive.
struct ObservedWindow<'a> {
    trace: &'a sync_trace::Scope,
    id: u64,
    outcome: End,
}
impl Drop for ObservedWindow<'_> {
    fn drop(&mut self) {
        self.trace
            .note(Subject::default().because(Some(self.id)), || {
                Detail::Window(RecordedWindow::End(self.outcome))
            });
    }
}

pub(super) trait Job {
    fn paths(&self) -> Vec<String>;
    fn entry_id(&self) -> &str;
    fn input(&self) -> Result<Input, &'static str>;
    fn interactive(&self) -> bool {
        false
    }
}

enum Signal<T> {
    Wake,
    Finished(Delivery, T),
    Flush,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: SessionStore<Error = H::Error>>
    Queue<'_, H, T, S>
{
    pub(super) async fn run_window<J: Job, F: Future>(
        &self,
        direction: BatchDirection,
        stop: &Cell<bool>,
        saves: Option<&crate::driver::SaveSignal>,
        mut pending: VecDeque<J>,
        start: impl Fn(J, Command, sync_core::Token) -> F,
        mut observe: impl AsyncFnMut(Window<'_, J, F::Output>) -> Result<(), H::Error>,
    ) -> Result<(), H::Error> {
        let capacity = || Capacity {
            preparation: self.blocks.preparation_window(direction),
            committing: self.blocks.waiting_metadata(),
        };
        let trace = self.blocks.coordinator.trace();
        let window = trace.note(sync_trace::evidence::Subject::default(), || {
            sync_trace::evidence::Detail::Window(sync_trace::evidence::push::Window::Start {
                upload: direction == BatchDirection::Put,
            })
        });
        let mut observed = window.map(|id| ObservedWindow {
            trace,
            id,
            outcome: End::Cancelled,
        });
        let mut planner = dispatch::Window::new(pending.len(), saves.is_some());
        let mut active = FuturesUnordered::new();
        let mut result = async {
            loop {
                if stop.get() {
                    planner.observe(Event::Stop);
                }
                let event = match planner.next(capacity(), !pending.is_empty()) {
                    Next::Offer(slot) => {
                        self.check()?;
                        observe(Window::Admitting {
                            waiting: &mut pending,
                            slot,
                        })
                        .await?;
                        if !planner.offered(slot, pending.front().map(Job::interactive), stop.get())
                        {
                            continue;
                        }
                        // Page reads, progress and save promotion can re-enter
                        // the host. Check the lifetime again before admission.
                        self.check()?;
                        let job = pending.front().unwrap();
                        let id = job.entry_id();
                        let entry = id.parse().map_err(H::invalid)?;
                        // A progress callback can fence an entry after the page read.
                        let input = if self.blocks.coordinator.recovery_pending(id) {
                            Input::RecoveryPending
                        } else {
                            job.input().map_err(H::invalid)?
                        };
                        let Some((delivery, command)) = planner
                            .dispatch(
                                crate::execution::observation::entry_id(entry),
                                job.interactive(),
                                input,
                                job.paths(),
                            )
                            .map_err(|err| match err {
                                dispatch::Error::Claim(
                                    sync_core::scheduler::window::Error::InvalidJournal,
                                ) => H::invalid("Unresolved v3 queued edit"),
                                _ => H::invalid("Invalid v3 worker admission"),
                            })?
                        else {
                            // An active worker holds the name. Retain the candidate
                            // until a completion releases its reservations.
                            continue;
                        };
                        self.blocks.admitted(
                            window,
                            delivery.token(),
                            id,
                            job.interactive(),
                            input,
                            command,
                        );
                        #[cfg(feature = "test-support")]
                        self.blocks.host.planned_file(
                            delivery.token().entry,
                            crate::driver::trace::File::Admit {
                                delivery: delivery.token().sequence,
                                worker: crate::driver::trace::worker(command),
                                interactive: job.interactive(),
                            },
                        );
                        let work = start(pending.pop_front().unwrap(), command, delivery.token());
                        active.push(async move { (delivery, work.await) });
                        continue;
                    }
                    Next::NoCapacity => return Err(H::invalid("No v3 worker capacity")),
                    Next::Done => return Ok(()),
                    Next::Flush => Signal::Flush,
                    Next::Poll => {
                        poll_fn(|cx| {
                            if !stop.get() && saves.is_some_and(|signal| signal.changed(cx.waker()))
                            {
                                return Poll::Ready(Signal::Wake);
                            }
                            let before = capacity();
                            let next = if let Some(batches) = &self.blocks.batches {
                                batches.poll(planner.solitary(!pending.is_empty()), || {
                                    active.poll_next_unpin(cx)
                                })
                            } else {
                                active.poll_next_unpin(cx)
                            };
                            match next {
                                Poll::Ready(Some((key, result))) => {
                                    return Poll::Ready(Signal::Finished(key, result));
                                }
                                Poll::Ready(None) => unreachable!("scheduler owns a live delivery"),
                                Poll::Pending => {}
                            }
                            if (stop.get() || planner.flush_tail(!pending.is_empty()))
                                && let Some(batches) = &self.blocks.batches
                            {
                                batches.flush_tail(active.len());
                            }
                            match planner.pending(before, capacity(), !pending.is_empty()) {
                                Pending::Wait => Poll::Pending,
                                Pending::Recheck => Poll::Ready(Signal::Wake),
                                Pending::Flush => Poll::Ready(Signal::Flush),
                            }
                        })
                        .await
                    }
                };
                match event {
                    Signal::Wake => {
                        planner.observe(Event::Wake);
                    }
                    Signal::Flush => {
                        observe(Window::Flush).await?;
                        planner.observe(Event::Flushed);
                    }
                    Signal::Finished(delivery, output)
                        if planner.observe(Event::Finished(delivery)) == Update::Accept =>
                    {
                        self.blocks.joined(window, delivery.token(), true);
                        let mut flush = false;
                        observe(Window::Finished(output, &mut flush)).await?;
                        if flush {
                            planner.observe(Event::RequestFlush);
                        }
                    }
                    Signal::Finished(delivery, _) => {
                        self.blocks.joined(window, delivery.token(), false)
                    }
                }
            }
        }
        .await;

        if let Some(observed) = &mut observed {
            observed.outcome = if result.is_ok() {
                End::Completed
            } else {
                End::Failed
            };
        }
        // A host copy or commit can outlive a dropped future. Join admitted
        // work under the existing guards, without advancing past an error.
        if result.is_err() {
            stop.set(true);
            while !active.is_empty() {
                self.check()?;
                if let Some(batches) = &self.blocks.batches {
                    batches.flush_tail(active.len());
                }
                if let Some((delivery, output)) = active.next().await {
                    self.blocks.joined(window, delivery.token(), false);
                    // A superseded edit must not hide an actual failure in a sibling.
                    if result.as_ref().is_err_and(H::is_invalidated)
                        && let Err(error) = observe(Window::Joining(output)).await
                        && !H::is_invalidated(&error)
                    {
                        result = Err(error);
                    }
                }
            }
        }
        result
    }
}

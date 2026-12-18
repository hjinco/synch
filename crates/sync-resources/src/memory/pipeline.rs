//! Bound speculative work before a host reads any bytes. A payload keeps
//! its place across stages, including time spent waiting for an HTTP slot.
use super::{
    ContentReservation, Hold, Policy, Purpose, ResourceLimits, Stage, StageQueue, Work,
    schedule::Descriptor,
};
use std::{
    cell::{Cell, RefMut},
    future::poll_fn,
    pin::pin,
    rc::{Rc, Weak},
    task::{Poll, Waker},
};
use sync_platform::Bytes;

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct PipelineUsage {
    pub waiting: u64,
    pub bulk: u64,
    pub protected: u64,
}

type Signal = Cell<Option<Waker>>;

#[derive(Default)]
struct Listeners(Vec<Weak<Signal>>);

impl Listeners {
    fn listen(&mut self) -> Rc<Signal> {
        self.0.retain(|weak| weak.strong_count() != 0);
        let signal = Rc::new(Signal::default());
        self.0.push(Rc::downgrade(&signal));
        signal
    }

    fn notify(&mut self, wake: &mut Vec<Waker>) {
        self.0.retain(|weak| {
            let Some(signal) = weak.upgrade() else {
                return false;
            };
            wake.extend(signal.take());
            true
        });
    }
}

#[derive(Default)]
pub(super) struct Flow {
    pub usage: PipelineUsage,
    space: Listeners,
    cancellation: Listeners,
}

impl Flow {
    pub fn room(&self, limits: ResourceLimits) -> bool {
        self.usage.waiting < limits.lookahead
    }

    pub fn remaining(&self, policy: Policy, limits: ResourceLimits) -> u64 {
        if policy == Policy::Bulk {
            limits.initial_blocks - self.usage.bulk
        } else {
            // Bound small payloads too, even for empty files. Keep them
            // independent of a stalled attachment.
            limits.http_requests - self.usage.protected
        }
    }

    fn count(&mut self, policy: Policy) -> &mut u64 {
        if policy == Policy::Bulk {
            &mut self.usage.bulk
        } else {
            &mut self.usage.protected
        }
    }

    pub fn acquire(&mut self, policy: Policy) {
        self.usage.waiting -= 1;
        *self.count(policy) += 1;
    }

    pub fn release(&mut self, policy: Policy) {
        *self.count(policy) -= 1;
    }

    pub fn notify_space(&mut self, wake: &mut Vec<Waker>) {
        self.space.notify(wake);
    }

    pub fn notify_all(&mut self, wake: &mut Vec<Waker>) {
        self.notify_space(wake);
        self.cancellation.notify(wake);
    }
}

/// One admitted payload. The operation supplies stage callbacks and owns
/// file identity checks, path locks and all decisions about publication.
pub struct Pipeline<'a, B, E> {
    queue: &'a StageQueue<B, E>,
    generation: u64,
    work: Work,
    first: Option<Hold>,
    reservation: ContentReservation<B, E>,
    send: Hold,
}

impl<B: Bytes + Clone + 'static, E: Clone> StageQueue<B, E> {
    pub fn pipeline_usage(&self) -> PipelineUsage {
        self.budget
            .inner
            .borrow()
            .fixed
            .as_ref()
            .unwrap()
            .flow
            .usage
    }

    fn flow(&self) -> RefMut<'_, Flow> {
        RefMut::map(self.budget.inner.borrow_mut(), |ledger| {
            &mut ledger.fixed.as_mut().unwrap().flow
        })
    }

    fn price(&self, mut work: Work, send_bytes: u64) -> Result<Work, E> {
        work.bytes = work
            .bytes
            .checked_add(send_bytes)
            .ok_or_else(|| (self.budget.invalid)("Pipeline byte cost overflow."))?;
        Ok(work)
    }

    /// Pause the source after a declined offer. Recheck this exact work
    /// even if other producers filled the lookahead before the first poll.
    /// No descriptor, buffer or stage permit is queued by this wait.
    pub async fn wait_for_space(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
    ) -> Result<(), E> {
        self.check(generation)?;
        let work = self.price(work, send_bytes)?;
        let policy = work.policy(self.limits);
        let bytes = self
            .budget
            .inner
            .borrow()
            .validate_request(work.bytes as f64, policy)
            .map_err(self.budget.invalid)?;
        let mut candidate = Descriptor {
            bytes,
            policy,
            work: Some(work),
            payload: true,
            arrival: 0,
        };
        let signal = self.flow().space.listen();
        poll_fn(|cx| {
            self.check(generation)?;
            let ledger = self.budget.inner.borrow();
            candidate.arrival = ledger.fixed.as_ref().unwrap().grants;
            if ledger.can_enqueue(&candidate) {
                Poll::Ready(Ok(()))
            } else {
                signal.set(Some(cx.waker().clone()));
                Poll::Pending
            }
        })
        .await
    }

    /// Submit the first stage with a payload-free callback. The work price
    /// excludes the additional host send copy. None means backpressure:
    /// keep the source cursor in place and retry after capacity returns.
    pub fn try_start<T>(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
        process: impl AsyncFnOnce(&mut Pipeline<'_, B, E>) -> Result<T, E>,
    ) -> Result<Option<impl Future<Output = Result<T, E>>>, E> {
        let work = self.price(work, send_bytes)?;
        let Some(start) = self.submit(generation, work, true)? else {
            return Ok(None);
        };
        Ok(Some(async move {
            let reservation = start.ready().await?;
            let send = reservation.hold(send_bytes)?;
            let mut pipeline = Pipeline {
                queue: self,
                generation,
                work,
                first: Some(reservation.stage_permit(send.clone())?),
                reservation,
                send,
            };
            // Cancellation must also wake a consumer stalled outside the
            // scheduler (including a path lock or a host operation).
            let signal = self.flow().cancellation.listen();
            let result = {
                let mut run = pin!(process(&mut pipeline));
                poll_fn(|cx| {
                    self.check(generation)?;
                    signal.set(Some(cx.waker().clone()));
                    let result = run.as_mut().poll(cx);
                    self.check(generation)?;
                    result
                })
                .await
            };
            // Releasing the payload can synchronously wake a peer that
            // stops this session. Check after all local guards have dropped.
            drop(pipeline);
            self.check(generation)?;
            result
        }))
    }
}

impl<B: Bytes + Clone + 'static, E: Clone> Pipeline<'_, B, E> {
    /// Run one stage at a time. A detached host must keep the supplied
    /// hold until completion. The next stage never waits for more bytes.
    pub async fn stage<T>(
        &mut self,
        stage: Stage,
        run: impl AsyncFnOnce(&ContentReservation<B, E>, Hold) -> Result<T, E>,
    ) -> Result<T, E> {
        self.queue.check(self.generation)?;
        let permit = if let Some(permit) = self.first.take() {
            if stage != self.work.stage {
                return Err((self.queue.budget.invalid)(
                    "Unexpected initial pipeline stage.",
                ));
            }
            permit
        } else {
            // A bulk-priced note cannot acquire the protected HTTP slot
            // just because its bytes were charged at the previous stage.
            let purpose = if self.reservation.lease.policy == Policy::Bulk {
                Purpose::Other
            } else {
                self.work.purpose
            };
            let next = self
                .queue
                .submit(
                    self.generation,
                    Work {
                        stage,
                        bytes: 0,
                        purpose,
                        ..self.work
                    },
                    false,
                )?
                .expect("continuation")
                .ready()
                .await?;
            next.stage_permit(self.send.clone())?
        };
        let result = permit.scope(run(&self.reservation, permit.clone())).await;
        drop(permit);
        self.queue.check(self.generation)?;
        result
    }
}

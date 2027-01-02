//! A session owns cancellation, the shared budget owns all selection and permits.
use super::{
    Budget, ByteBudget, ContentReservation, Hold, Kind, Lease, Policy, Work, shared::Scope,
};
use std::{
    cell::{Cell, RefCell},
    collections::VecDeque,
    rc::{Rc, Weak},
};
use sync_platform::Bytes;

/// One terminal observation for an actually dispatched stage. Record
/// demand while the permit is still held. Only a current completion can
/// change policy or advance the operation that submitted it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StageOutcome {
    Complete,
    Failed,
    Congested,
}

#[derive(Clone, Copy, Debug)]
pub struct Completion {
    pub stage: super::Stage,
    pub queued: f64,
    pub started: f64,
    pub finished: f64,
    pub outcome: StageOutcome,
}

type Tickets<B> = Rc<RefCell<VecDeque<Weak<Lease<Scope, B>>>>>;

pub struct StageQueue<B, E> {
    pub(super) session: sync_scheduler::ready::Session,
    pub(super) budget: ByteBudget<B, E>,
    generation: Cell<Option<u64>>,
    tickets: Tickets<B>,
}

/// Move the reservation with the buffers. Clone the permit for a detached
/// worker or a host promise. Drop it before waiting on another stage.
pub struct StageGrant<B, E> {
    pub reservation: ContentReservation<B, E>,
    pub permit: Hold,
}

pub(super) struct Pending<B, E> {
    budget: ByteBudget<B, E>,
    lease: Rc<Lease<Scope, B>>,
    tickets: Tickets<B>,
}

impl<B, E> Drop for Pending<B, E> {
    fn drop(&mut self) {
        // Grants are usually claimed in queue order. Stop at the matching
        // ticket instead of revisiting every unclaimed job on each poll.
        let mut tickets = self.tickets.borrow_mut();
        if let Some(index) = tickets
            .iter()
            .position(|t| t.as_ptr() == Rc::as_ptr(&self.lease))
        {
            tickets.remove(index);
        }
    }
}

impl<B: Bytes + Clone, E: Clone> Pending<B, E> {
    pub(super) async fn ready(self) -> Result<ContentReservation<B, E>, E> {
        let ready = self.lease.ready().await;
        self.budget.check()?;
        if !ready {
            return Err((self.budget.invalid)("Stage generation was cancelled."));
        }
        Ok(ContentReservation {
            lease: self.lease.clone(),
            budget: self.budget.clone(),
        })
    }
}

impl<B: Bytes + Clone, E: Clone> ByteBudget<B, E> {
    pub fn stages(&self) -> Option<StageQueue<B, E>> {
        let session = self
            .inner
            .borrow_mut()
            .schedule
            .as_mut()?
            .selector
            .session()?;
        Some(StageQueue {
            session,
            budget: self.clone(),
            generation: Cell::new(Some(0)),
            tickets: Rc::default(),
        })
    }
}

impl<B: Bytes + Clone + 'static, E: Clone> StageQueue<B, E> {
    pub fn complete(&self, generation: u64, event: Completion) -> Result<(), E> {
        let Completion {
            stage,
            queued,
            started,
            finished,
            outcome,
        } = event;
        self.budget
            .record_stage(stage, started - queued, finished - started);
        self.check(generation)?;
        match outcome {
            StageOutcome::Complete => self.budget.local_completed(stage, started, finished),
            StageOutcome::Congested if stage == super::Stage::Http => {
                self.budget.http_congested(finished)
            }
            _ => {}
        }
        // Applying a target can wake a different session synchronously.
        self.check(generation)
    }

    pub(super) fn policy(&self, work: Work) -> Policy {
        self.budget.policy(work.bytes, work.purpose)
    }

    pub fn request(
        &self,
        generation: u64,
        work: Work,
    ) -> impl Future<Output = Result<StageGrant<B, E>, E>> + use<B, E> {
        self.request_priced(generation, work, self.policy(work))
    }

    pub(super) fn request_priced(
        &self,
        generation: u64,
        work: Work,
        policy: Policy,
    ) -> impl Future<Output = Result<StageGrant<B, E>, E>> + use<B, E> {
        let request = self.submit(generation, work, policy, Kind::Standalone, None);
        async move {
            let reservation = request?.expect("standalone stage").ready().await?;
            let permit = reservation.stage_permit(Hold::default())?;
            Ok(StageGrant {
                reservation,
                permit,
            })
        }
    }

    /// Only callers holding a live payload on this budget can continue
    /// through a whole-file barrier. Keep it pinned across the permit wait.
    pub(super) async fn continuation(
        &self,
        generation: u64,
        work: Work,
        parent: Hold,
    ) -> Result<Hold, E> {
        if work.bytes != 0 {
            return Err((self.budget.invalid)(
                "A continuation cannot request more bytes.",
            ));
        }
        self.check(generation)?;
        let policy = self.policy(work);
        if let Some(permit) =
            Budget::handoff(&self.budget.inner, work, policy, self.session, &parent)
        {
            return Ok(permit);
        }
        let next = self
            .submit(generation, work, policy, Kind::Continuation, None)?
            .expect("continuation")
            .ready()
            .await?;
        next.stage_permit(parent)
    }

    pub(super) fn submit(
        &self,
        generation: u64,
        work: Work,
        policy: Policy,
        kind: Kind,
        turn: Option<&super::schedule::Turn>,
    ) -> Result<Option<Pending<B, E>>, E> {
        self.check(generation)?;
        let budget = self.budget.clone();
        let Some(lease) = Budget::enqueue(
            &budget.inner,
            work.bytes as f64,
            policy,
            Some(work),
            kind,
            self.session,
            turn,
        )
        .map_err(budget.invalid)?
        else {
            return Ok(None);
        };
        // Admission may wake an executor that invalidates this generation.
        self.check(generation)?;
        self.tickets.borrow_mut().push_back(Rc::downgrade(&lease));
        Ok(Some(Pending {
            budget,
            lease,
            tickets: self.tickets.clone(),
        }))
    }

    pub fn check(&self, generation: u64) -> Result<(), E> {
        self.budget.check()?;
        if self.generation.get() != Some(generation) {
            return Err((self.budget.invalid)("Stage generation was cancelled."));
        }
        Ok(())
    }
}

impl<B, E> StageQueue<B, E> {
    pub fn generation(&self) -> Option<u64> {
        self.generation.get()
    }

    /// Invalidate stale submissions before any wake can re-enter. A grant
    /// delivered to a running consumer is no longer a ticket.
    pub fn invalidate(&self) {
        self.generation
            .set(self.generation.get().and_then(|n| n.checked_add(1)));
        self.cancel_pending();
    }

    pub fn close(&self) {
        self.generation.set(None);
        self.cancel_pending();
    }

    fn cancel_pending(&self) {
        let tickets = self.tickets.take();
        let wake = {
            let mut budget = self.budget.inner.borrow_mut();
            let mut wake = tickets
                .iter()
                .filter_map(Weak::upgrade)
                .filter_map(|lease| lease.reclaim(&mut budget))
                .collect::<Vec<_>>();
            // Sessions can have interleaved tickets. Unlink this generation
            // once and preserve the relative order of every other session.
            if !tickets.is_empty() {
                budget.waiting.discard_released(|slot| {
                    matches!(*slot.borrow(), super::admission::State::Released)
                });
            }
            let schedule = budget.schedule.as_mut().unwrap();
            schedule.producers.cancel(self.session);
            schedule.flow.notify_all(&mut wake);
            wake.extend(budget.drain());
            wake
        };
        for waker in wake {
            waker.wake();
        }
    }
}

impl<B, E> Drop for StageQueue<B, E> {
    fn drop(&mut self) {
        self.close();
    }
}

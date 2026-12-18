//! A session owns cancellation, the shared budget owns all selection and permits.
use super::{
    Budget, ByteBudget, ContentReservation, Hold, Lease, ResourceLimits, Work, shared::Scope,
};
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};
use sync_platform::Bytes;

type Tickets<B> = Rc<RefCell<Vec<Weak<Lease<Scope, B>>>>>;

pub struct StageQueue<B, E> {
    budget: ByteBudget<B, E>,
    limits: ResourceLimits,
    generation: Cell<Option<u64>>,
    tickets: Tickets<B>,
}

/// Move the reservation with the buffers. Clone the permit for a detached
/// worker or a host promise. Drop it before waiting on another stage.
pub struct StageGrant<B, E> {
    pub reservation: ContentReservation<B, E>,
    pub permit: Hold,
}

struct Pending<B> {
    lease: Rc<Lease<Scope, B>>,
    tickets: Tickets<B>,
}

impl<B> Drop for Pending<B> {
    fn drop(&mut self) {
        self.tickets
            .borrow_mut()
            .retain(|ticket| ticket.as_ptr() != Rc::as_ptr(&self.lease));
    }
}

impl<B: Bytes + Clone, E: Clone> ByteBudget<B, E> {
    pub fn stages(&self) -> Option<StageQueue<B, E>> {
        Some(StageQueue {
            budget: self.clone(),
            limits: self.fixed_limits()?,
            generation: Cell::new(Some(0)),
            tickets: Rc::default(),
        })
    }
}

impl<B: Bytes + Clone + 'static, E: Clone> StageQueue<B, E> {
    pub fn request(
        &self,
        generation: u64,
        work: Work,
    ) -> impl Future<Output = Result<StageGrant<B, E>, E>> + use<B, E> {
        let budget = self.budget.clone();
        let pending = self.check(generation).and_then(|()| {
            let lease = Budget::enqueue(
                &budget.inner,
                work.bytes as f64,
                work.policy(self.limits),
                Some(work),
            )
            .map_err(budget.invalid)?;
            self.tickets.borrow_mut().push(Rc::downgrade(&lease));
            Ok(Pending {
                lease,
                tickets: self.tickets.clone(),
            })
        });
        async move {
            let pending = pending?;
            let ready = pending.lease.ready().await;
            budget.check()?;
            if !ready {
                return Err((budget.invalid)("Stage generation was cancelled."));
            }
            let reservation = ContentReservation {
                lease: pending.lease.clone(),
                budget,
            };
            let permit = reservation.stage_permit()?;
            Ok(StageGrant {
                reservation,
                permit,
            })
        }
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
        if tickets.is_empty() {
            return;
        }
        let wake = {
            let mut budget = self.budget.inner.borrow_mut();
            let mut wake = tickets
                .iter()
                .filter_map(Weak::upgrade)
                .filter_map(|lease| lease.reclaim(&mut budget))
                .collect::<Vec<_>>();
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

//! Protocol-independent state projections, admission and durable operation contracts.
pub(crate) mod admission;
pub mod coordinator;
pub(crate) mod effects;
pub mod listing;
pub mod mutation;
pub(crate) mod observation;
pub(crate) mod projection;
pub mod publication;
pub mod selection;

// Native executors can drop a suspended future. Restore timer and queue state
// on cancellation as well as on normal completion.
pub(crate) struct OnDrop<F: Fn()>(pub(crate) F);
impl<F: Fn()> Drop for OnDrop<F> {
    fn drop(&mut self) {
        (self.0)()
    }
}

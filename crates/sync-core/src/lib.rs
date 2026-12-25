//! Deterministic sync decisions. The host supplies observations and keeps
//! ownership of bytes, secrets, clocks and authenticated protocol messages.
//!
//! Serialize inputs per entry. Durably compare-and-swap each transition's
//! checkpoint (including its referenced material) against the previous one
//! **before** releasing the effect. On failure discard the transition and
//! retry from the actual checkpoint. On open always deliver [Event::Reopen].
#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

pub mod cursor;
pub mod incoming;
pub mod installation;
mod invariant;
pub mod journal;
mod model;
pub mod namespace;
pub mod planner;
pub mod publication;
mod reconcile;
pub mod scan;
pub mod scheduler;
mod transition;

pub use model::*;
pub use reconcile::{
    Decision as Resolution, Observation, without_base_digest, without_remote_digest,
};
pub use transition::{Entry, Transition};

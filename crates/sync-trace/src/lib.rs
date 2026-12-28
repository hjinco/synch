//! Local, bounded sync traces with no engine, clock or I/O dependencies.
#![forbid(unsafe_code)]

mod event;
mod file;
mod recorder;
mod replay;
mod state;

pub use event::*;
pub use file::{File, Publication, Worker};
pub use recorder::{EntryId, FileTrace, Observer, Recorder, WindowTrace};
pub use replay::{Divergence, Operation, Summary};
pub use state::*;

#[cfg(test)]
mod tests;

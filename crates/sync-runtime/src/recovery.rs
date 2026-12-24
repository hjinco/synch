//! Execute write-journal decisions under the original attachment and locks.
mod gate;
pub(crate) use gate::ReplayGate;
use sync_core::journal::{
    AfterWrite, Download, DownloadAction, EntryState, Merge, MergeAction, Write,
};

mod copy;
pub use copy::PathKind;
use copy::{CopyIo, save_copy};
mod write;
use write::*;
mod journal;
pub(crate) use journal::recover;
mod replay;
use replay::*;
pub mod host;
#[cfg(test)]
mod tests;

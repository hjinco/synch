//! Host contracts for whole-file uploads. Admission and publication stay private.
mod acceptance;
pub(crate) mod adapter;
pub mod blocked;
mod commit;
mod driver;
mod ports;
pub(crate) mod progress;
mod queue;
mod run;
pub(crate) mod service;
mod storage;
mod whole;
pub(super) mod workspace;

pub use adapter::Host;
pub use ports::{MetadataContext, MetadataReader};
pub use storage::Backend;
pub use whole::{WireMutation, payload};
pub use workspace::Files;

use crate::execution::admission;
use queue::Candidate;
use run::Completion;

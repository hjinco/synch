//! Local, bounded sync traces with no engine, clock or I/O dependencies.
#![forbid(unsafe_code)]

// Unit-only choices have the same wire representation throughout the trace.
// Keep variants in declaration order for binary archives.
macro_rules! choices {
    ($($(#[$attr:meta])* $name:ident { $($(#[$tag:meta])* $item:ident),+ $(,)? })+) => {$(
        $(#[$attr])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "kebab-case")]
        pub enum $name { $($(#[$tag])* $item),+ }
    )+};
}

pub mod archive;
mod event;
pub mod evidence;
mod file;
mod recorder;
mod replay;
pub mod safety;
mod state;

pub use event::*;
pub use file::{File, Publication, Worker};
pub use recorder::{Observer, Recorder, Scope};
pub use replay::{Divergence, Summary};
pub use state::*;

#[cfg(any(test, feature = "test-support"))]
#[path = "tests/fixture.rs"]
pub mod fixture;

#[cfg(test)]
mod tests;

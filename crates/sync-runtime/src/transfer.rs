//! Route one admitted batch through the writer negotiated for its socket.
mod dispatch;
mod driver;
pub mod events;
mod isolated;
mod replica;
mod selection;
pub mod v2;
pub mod v3;

use crate::runtime::activity;
pub(crate) use dispatch::Replica;
pub use dispatch::pull_session;
pub use isolated::AuxiliaryHost;
pub use selection::PullFiles;

#[derive(PartialEq, Eq)]
pub enum PullMode {
    Scheduled,
    Recover(Vec<String>),
    History,
}

enum Work {
    Pull(PullMode),
    Push {
        generation: u64,
        priority: Vec<String>,
    },
}

impl Work {
    fn kind(&self) -> activity::Kind {
        match self {
            Self::Pull(_) => activity::Kind::Pull,
            Self::Push { .. } => activity::Kind::Push,
        }
    }
}

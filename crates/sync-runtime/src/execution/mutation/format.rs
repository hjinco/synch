//! Before a deployment is known, new drafts must be readable by both
//! writers and outstanding whole-file dispatches must stay protected.
//! An existing base or unsent create always retains its original format.
use super::{Row, Writer};
use sync_protocol::realtime::SyncProtocol;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LocalFormat {
    Portable,
    Whole,
    Blocks,
}

impl From<Option<SyncProtocol>> for LocalFormat {
    fn from(protocol: Option<SyncProtocol>) -> Self {
        match protocol {
            None => Self::Portable,
            Some(SyncProtocol::V2) => Self::Whole,
            Some(SyncProtocol::V3) => Self::Blocks,
        }
    }
}

impl LocalFormat {
    pub fn current(io: &(impl Writer + ?Sized)) -> Self {
        io.local_protocol().into()
    }

    pub(super) fn for_edit(io: &impl Writer, origin: Option<&Row>) -> Self {
        match origin {
            Some(row) if row.v3.is_some() => Self::Blocks,
            Some(_) => Self::Whole,
            None => Self::current(io),
        }
    }

    pub fn blocks(self) -> bool {
        self == Self::Blocks
    }

    pub fn protect_legacy(self) -> bool {
        self != Self::Whole
    }
}

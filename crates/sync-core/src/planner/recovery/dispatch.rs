//! A held name cannot be used for a fresh upload. A recovery command
//! always addresses the original request, including after a lost reply.
use super::Planner;
use crate::planner::state::{Pending, Publication};
use crate::publication::Phase;
use crate::publication::{BeforeRefresh, Proof, Work, recovery::Journal};
use alloc::string::String;

/// The old request and the authenticated newer head can have different
/// names. Carry the original path through receipt recovery and revalidation.
pub struct Successor<'a, I> {
    pub entry: I,
    pub path: Option<&'a str>,
    pub direct: bool,
    pub same_envelope: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision<I> {
    Continue,
    Defer,
    Upgrade {
        entry: I,
    },
    Refresh {
        entry: I,
        path: String,
        before: BeforeRefresh,
    },
}

impl Pending<'_> {
    /// Consult selection only for unsent edits. A submitted request can
    /// have a lost acknowledgement even without a deferred selection.
    pub fn refresh<I: Copy>(
        self,
        head: Successor<'_, I>,
        marked: impl FnOnce(I) -> bool,
        can_reopen: impl FnOnce() -> bool,
    ) -> Result<Decision<I>, &'static str> {
        let entry = head.entry;
        let Publication::Block { phase, .. } = self.publication else {
            return Ok(Decision::Upgrade { entry });
        };
        if self.blocked
            || self.displaced
            || !self.matches_source
            || phase == Phase::Queued && !marked(entry)
            || !can_reopen()
        {
            return Ok(Decision::Continue);
        }
        let path = head.path.ok_or("Missing pending path")?;
        Ok(
            match phase.before_refresh(head.direct, head.same_envelope) {
                Some(before) => Decision::Refresh {
                    entry,
                    path: path.into(),
                    before,
                },
                None => Decision::Continue,
            },
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Claim {
    Reopen,
    Cancel,
    Lookup { cancel: bool },
    Defer,
}

impl Planner {
    /// A pre-phase dispatch may have reached commit. Metadata has no staged
    /// bytes. For an unmarked transfer we cannot safely attempt publication
    /// while another entry owns the name, even inside receipt retention.
    pub fn claim(work: Work, journal: Journal, retained: impl FnOnce() -> bool) -> Claim {
        let cancel = match (work, journal) {
            (Work::Seal | Work::VerifyMetadata, Journal::Unmarked) => return Claim::Reopen,
            (Work::Resume(_), Journal::Sending) => return Claim::Cancel,
            (Work::Resolve(_, Proof::Metadata), Journal::Unmarked) => false,
            (Work::Resolve(_, Proof::Transfer), Journal::Committing) => true,
            _ => return Claim::Defer,
        };
        if retained() {
            Claim::Lookup { cancel }
        } else {
            Claim::Defer
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Receipt {
    Accepted,
    Moved,
    Rejected,
    Deferred,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Resume {
    Refresh,
    Reopen,
    Accepted,
    Rescan,
    Defer,
}

impl BeforeRefresh {
    /// A plain refresh must not manufacture a rejection. Only reopen a
    /// possibly accepted request after a definitive, authenticated rejection.
    pub fn resume(self, receipt: Option<Receipt>) -> Resume {
        match (self, receipt) {
            (Self::Queued, None) => Resume::Refresh,
            (Self::Reopen, None) | (Self::RecoverReceipt, Some(Receipt::Rejected)) => {
                Resume::Reopen
            }
            (Self::RecoverReceipt, Some(Receipt::Accepted)) => Resume::Accepted,
            (Self::RecoverReceipt, Some(Receipt::Moved)) => Resume::Rescan,
            _ => Resume::Defer,
        }
    }
}

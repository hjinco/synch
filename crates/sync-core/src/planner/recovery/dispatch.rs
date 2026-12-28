//! A held name cannot be used for a fresh upload. A recovery command
//! always addresses the original request, including after a lost reply.
use super::Planner;
use crate::planner::state::{Pending, Publication};
use crate::publication::Phase;
use crate::publication::{BeforeRefresh, Proof, Work};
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
            match if self.proof == Proof::Transfer && phase != Phase::Queued {
                Some(BeforeRefresh::Reopen)
            } else {
                phase.before_refresh(head.direct, head.same_envelope)
            } {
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
    Lookup,
    Defer,
}

impl Planner {
    pub fn claim<M>(work: Work<M>, retained: impl FnOnce() -> bool) -> Claim {
        match work {
            // A competing entry owns the name. The upload needs a new
            // destination before publication, even if its body is sealed.
            Work::Seal | Work::ReplayUpload(_) | Work::VerifyMetadata => Claim::Reopen,
            Work::ReplayMetadata(_) if retained() => Claim::Lookup,
            Work::ReplayMetadata(_) => Claim::Defer,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Receipt {
    Accepted,
    Moved,
    Reopen,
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
    /// Reopen rejected requests and unconfirmed uploads without retained evidence as local edits.
    /// A plain refresh alone cannot establish either outcome.
    pub fn resume(self, receipt: Option<Receipt>) -> Resume {
        match (self, receipt) {
            (Self::Queued, None) => Resume::Refresh,
            (Self::Reopen, None) | (Self::RecoverReceipt, Some(Receipt::Reopen)) => Resume::Reopen,
            (Self::RecoverReceipt, Some(Receipt::Accepted)) => Resume::Accepted,
            (Self::RecoverReceipt, Some(Receipt::Moved)) => Resume::Rescan,
            _ => Resume::Defer,
        }
    }
}

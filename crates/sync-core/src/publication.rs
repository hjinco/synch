//! Interpret the evidence a host can recover about an earlier publication.
//! The host authenticates the incoming revision and binds its exact envelope
//! to the original request. Neither a matching digest nor expiry is a receipt.

use crate::Mutation;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Phase {
    /// Includes an interrupted plan. No request could have been submitted.
    Queued,
    /// Includes older dispatches without a more precise phase marker.
    Submitted,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BeforeRefresh {
    Queued,
    /// Requeue a superseded metadata edit.
    Reopen,
    /// A later head can hide acceptance of the exact original request.
    RecoverReceipt,
}

impl Phase {
    /// Called for a *newer* authenticated head after checking eligibility.
    /// None leaves a possible echo for full verification under the path locks.
    pub fn before_refresh(
        self,
        direct_successor: bool,
        same_envelope: bool,
    ) -> Option<BeforeRefresh> {
        match self {
            Self::Queued => Some(BeforeRefresh::Queued),
            _ if direct_successor && same_envelope => None,
            Self::Submitted if direct_successor => Some(BeforeRefresh::Reopen),
            Self::Submitted => Some(BeforeRefresh::RecoverReceipt),
        }
    }
}

/// Whether the host proved that the request reuses the installed object.
/// Identical plaintext alone cannot establish that proof.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Proof {
    Metadata,
    /// An ordinary upload with a saved mutation can recover its exact receipt.
    SubmittedUpload,
    Transfer,
}

/// The planner only forwards the operation. Offline decisions use () so
/// they cannot carry an executable dispatch identity.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Work<M = Mutation> {
    Seal,
    VerifyMetadata,
    ReplayMetadata(M),
    ReplayUpload(M),
}

impl Phase {
    pub fn plan<M>(self, operation: M, proof: Proof) -> Work<M> {
        match (self, proof) {
            (Self::Submitted, Proof::SubmittedUpload) => Work::ReplayUpload(operation),
            (_, Proof::Transfer) | (Self::Queued, Proof::SubmittedUpload) => Work::Seal,
            (Self::Queued, Proof::Metadata) => Work::VerifyMetadata,
            (Self::Submitted, Proof::Metadata) => Work::ReplayMetadata(operation),
        }
    }
}

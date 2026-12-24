//! Interpret the evidence a host can recover about an earlier publication.
//! The host authenticates the incoming revision and binds its exact envelope
//! to the original request. Neither a matching digest nor expiry is a receipt.

pub mod recovery;
use crate::{Error, Mutation};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Phase {
    /// Includes an interrupted plan. No request could have been submitted.
    Queued,
    /// Ciphertext can exist on the server, but no commit was authorized.
    Sending,
    /// Includes older dispatches without a more precise phase marker.
    Submitted,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BeforeRefresh {
    Queued,
    /// The old proposal cannot have been accepted. Cancel any staging first.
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
            Self::Sending => Some(BeforeRefresh::Reopen),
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
    Transfer,
}

/// Resume from the last durable boundary. The first two commands have no
/// submitted identity. They can allocate new randomness after verification.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Work {
    Seal,
    VerifyMetadata,
    Resume(Mutation),
    Resolve(Mutation, Proof),
}

impl Phase {
    pub fn plan(self, operation: Mutation, proof: Proof) -> Result<Work, Error> {
        Ok(match (self, proof) {
            (Self::Queued, Proof::Transfer) => Work::Seal,
            (Self::Queued, Proof::Metadata) => Work::VerifyMetadata,
            (Self::Sending, Proof::Transfer) => Work::Resume(operation),
            (Self::Sending, Proof::Metadata) => return Err(Error::Invariant),
            (Self::Submitted, proof) => Work::Resolve(operation, proof),
        })
    }
}

/// A save is evidence about a particular upload. Even an undo must go
/// through source verification before submission.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Save {
    Stage { changed: bool },
    AwaitReceipt,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Submission {
    /// A different save already invalidated this unsubmitted body.
    Superseded,
    /// Verify the source, then durably mark the operation before sending.
    VerifyAndMark,
    /// The request may already have committed. Preserve its original fence.
    VerifyReplay,
}

impl Work {
    pub fn saved(self, changed: bool) -> Result<Save, Error> {
        match self {
            Self::Resume(_) => Ok(Save::Stage { changed }),
            Self::Resolve(_, Proof::Transfer) => Ok(Save::AwaitReceipt),
            _ => Err(Error::WrongOutcome),
        }
    }

    /// Gate both direct blocks and manifests. A completion for a replaced
    /// staging ID cannot mark the successor as submitted.
    pub fn before_submit(self, transfer: Mutation, superseded: bool) -> Result<Submission, Error> {
        match self {
            Self::Resume(id) if id == transfer => Ok(if superseded {
                Submission::Superseded
            } else {
                Submission::VerifyAndMark
            }),
            Self::Resolve(id, Proof::Transfer) if id == transfer => Ok(Submission::VerifyReplay),
            _ => Err(Error::WrongOutcome),
        }
    }

    /// A dispatched transfer owns its staging ID even if the source moved.
    /// Metadata rotations, including replay, need a joint destination check.
    pub fn needs_destination(self) -> bool {
        !matches!(self, Self::Resume(_) | Self::Resolve(_, Proof::Transfer))
    }

    /// A commit or receipt lookup may leave the host only after the proposed
    /// submission is durable and points at this exact operation.
    pub fn authorize(self, operation: Mutation) -> Result<Proof, Error> {
        match self {
            Self::Resolve(saved, proof) if operation == saved => Ok(proof),
            _ => Err(Error::WrongOutcome),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_save_can_supersede_staging_but_cannot_revoke_a_possible_commit() {
        let operation = Mutation(9);
        for changed in [true, false] {
            let stage = Work::Resume(operation);
            let replay = Work::Resolve(operation, Proof::Transfer);
            assert_eq!(stage.saved(changed), Ok(Save::Stage { changed }));
            assert_eq!(replay.saved(changed), Ok(Save::AwaitReceipt));
            assert_eq!(
                stage.before_submit(operation, changed),
                Ok(if changed {
                    Submission::Superseded
                } else {
                    Submission::VerifyAndMark
                })
            );
            assert_eq!(
                replay.before_submit(operation, changed),
                Ok(Submission::VerifyReplay)
            );
            for work in [stage, replay] {
                assert!(work.before_submit(Mutation(8), changed).is_err());
            }
            for work in [
                Work::Seal,
                Work::VerifyMetadata,
                Work::Resolve(operation, Proof::Metadata),
            ] {
                assert!(work.saved(changed).is_err());
                assert!(work.before_submit(operation, changed).is_err());
            }
        }
    }

    #[test]
    fn only_a_durable_submission_authorizes_the_exact_operation() {
        let saved = Mutation(1);
        for proof in [Proof::Metadata, Proof::Transfer] {
            for phase in [Phase::Queued, Phase::Sending, Phase::Submitted] {
                let work = phase.plan(saved, proof);
                if (phase, proof) == (Phase::Sending, Proof::Metadata) {
                    assert_eq!(work, Err(Error::Invariant));
                    continue;
                }
                let work = work.unwrap();
                assert!(work.authorize(Mutation(2)).is_err());
                if phase == Phase::Submitted {
                    assert_eq!(work.authorize(saved), Ok(proof));
                } else {
                    assert!(work.authorize(saved).is_err());
                }
                assert_eq!(
                    work.needs_destination(),
                    phase == Phase::Queued || proof == Proof::Metadata
                );
            }
        }
    }
}

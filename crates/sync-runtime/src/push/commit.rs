use super::{Mutation, Rejection, RejectionInput, rejection};
use crate::{
    Operation,
    push::run::{Accepted, PushRun, Rejected},
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

use super::uploads::{PublicationProof, ReadyContent};
use crate::MAX_SAFE_INTEGER;
use sync_content::ContentRef;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Request {
    pub(super) mutation_id: String,
    pub(super) entry_id: String,
    #[serde(flatten)]
    pub(super) mutation: Mutation,
}

/// Only this checked request can be serialized for publication. Whole v2
/// consumes the proof locally and sends the original authenticated fields.
pub(super) struct Publication(Box<Request>);

impl Publication {
    pub(super) fn new(
        request: Box<Request>,
        ready: Option<ReadyContent>,
    ) -> Result<Self, &'static str> {
        let mutation = &request.mutation;
        match (mutation.op, ready) {
            (Operation::Delete, None) if mutation.blob_id.is_none() && mutation.hash.is_none() => {}
            (Operation::Upsert, Some(content)) => {
                let ContentRef::WholeV2(id) = &content.reference else {
                    return Err("Cannot publish a v3 root through a legacy commit.");
                };
                if request.mutation_id != content.mutation_id
                    || request.entry_id != content.entry_id
                    || mutation.base_revision != content.base_revision
                    || mutation.blob_id.as_ref() != Some(id)
                    || mutation.hash.as_ref() != Some(&content.hash)
                    || mutation.references_base()
                        != (content.proof == PublicationProof::CommittedBase)
                {
                    return Err("Staged content does not match the pending mutation.");
                }
            }
            _ => return Err("Invalid content for push operation."),
        }
        Ok(Self(request))
    }

    pub(super) fn request(&self) -> &Request {
        &self.0
    }
}

mod wire;
pub use wire::{BatchReply, Reply, WireMutation};

#[derive(Debug, Default)]
pub struct ServerRejection {
    pub code: String,
    pub message: String,
}

#[derive(Default)]
pub(super) struct Receipt {
    effects: Effects,
    repairs: VecDeque<Repair>,
    accepted: Vec<Accepted>,
}

/// Produced only after validating the complete server response. Indices refer
/// to the original request order. Each repair carries its own server error.
#[derive(Default)]
pub(super) struct Effects {
    pub revisions: Vec<Option<u64>>,
    pub forget: Vec<String>,
    pub repairs: Vec<RepairEffect>,
}

pub(super) struct RepairEffect {
    pub index: usize,
    pub error: ServerRejection,
    pub action: Action,
}

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Stale,
    Replace,
    Copy,
    Clear,
    Fail,
}

struct Repair {
    action: Action,
    entry_id: String,
    base_revision: u64,
}

impl Receipt {
    pub(super) fn take_effects(&mut self) -> Effects {
        std::mem::take(&mut self.effects)
    }

    pub(super) fn pending(&self) -> bool {
        !self.accepted.is_empty() || !self.repairs.is_empty()
    }

    /// Only advance the checkpoint after the store transaction succeeds.
    pub fn applied(&mut self, run: &mut PushRun) {
        run.accepted(std::mem::take(&mut self.accepted));
    }

    pub fn repaired(
        &mut self,
        run: &mut PushRun,
        copied: bool,
    ) -> Result<&'static str, &'static str> {
        if !self.accepted.is_empty() {
            return Err("Apply accepted push entries before repairs");
        }
        let repair = self.repairs.front().ok_or("Unexpected push repair")?;
        let (outcome, reason) = match repair.action {
            Action::Stale => (
                Rejected::Stale {
                    entry_id: repair.entry_id.clone(),
                    base_revision: repair.base_revision,
                },
                "stale_revision",
            ),
            Action::Replace => (
                Rejected::Retry {
                    entry_id: repair.entry_id.clone(),
                },
                "requeued",
            ),
            Action::Copy | Action::Clear => (
                Rejected::Conflict {
                    conflicts_created: u64::from(copied),
                },
                "conflict",
            ),
            _ => return Err("Cannot complete a failed push repair"),
        };
        self.repairs.pop_front();
        run.rejected(outcome);
        Ok(reason)
    }
}

/// Validate the entire reply before the host releases any staged blob or
/// changes local state. Return indices in request order, even on replay.
pub(super) fn match_results(batch: Vec<Request>, results: Vec<Reply>) -> Result<Receipt, String> {
    let decisions = wire::validate(&batch, results)?;
    let mut receipt = Receipt::default();
    for (item, decision) in batch.into_iter().zip(decisions) {
        let deleted = item.mutation.op == Operation::Delete;
        let base_revision = item.mutation.base_revision;
        let blob_id = item.mutation.blob_id.clone();
        let position = receipt.effects.revisions.len();
        match decision {
            wire::Decision::Accepted { revision, cursor } => {
                receipt.effects.revisions.push(Some(revision));
                receipt.accepted.push(Accepted {
                    entry_id: item.entry_id,
                    cursor,
                    deleted,
                });
                if !deleted {
                    receipt.effects.forget.extend(blob_id);
                }
            }
            wire::Decision::Rejected {
                error,
                expected,
                received,
            } => {
                let rejection = rejection(RejectionInput {
                    mutation: item.mutation,
                    code: error.code.clone(),
                    expected,
                    received,
                });
                if matches!(rejection, Rejection::ReplaceBase | Rejection::ForgetAndFail) {
                    receipt.effects.forget.extend(blob_id);
                }
                let action = match rejection {
                    Rejection::Stale => Action::Stale,
                    Rejection::Conflict if deleted => Action::Clear,
                    Rejection::Conflict => Action::Copy,
                    Rejection::ReplaceBase => Action::Replace,
                    Rejection::ForgetAndFail | Rejection::Fail => Action::Fail,
                };
                receipt.effects.revisions.push(None);
                receipt.effects.repairs.push(RepairEffect {
                    index: position,
                    error,
                    action,
                });
                receipt.repairs.push_back(Repair {
                    action,
                    entry_id: item.entry_id,
                    base_revision,
                });
            }
        }
    }
    Ok(receipt)
}

/// A rename may reuse the deleted path. Only a different tracked owner makes
/// it safe to send a deletion while a file is present there.
pub(super) fn verify_delete(
    current: bool,
    present: bool,
    different_owner: bool,
) -> Option<super::service::Deferral> {
    if !current {
        Some(super::service::Deferral::Superseded)
    } else if present && !different_owner {
        Some(super::service::Deferral::Restored)
    } else {
        None
    }
}

#[cfg(test)]
mod tests;

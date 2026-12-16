use super::run::{Accepted, PushRun, Rejected};
use crate::Operation;
use serde::Serialize;
use std::collections::VecDeque;

mod wire;
pub use super::v2::WireMutation;
pub use wire::{BatchReply, Reply};

/// Match acknowledgements without copying the original request. Only a
/// publication that passed its protocol checks can supply a key.
pub(super) struct Key<'a> {
    pub mutation_id: &'a str,
    pub entry_id: &'a str,
    pub base_revision: u64,
    pub op: Operation,
}

pub(super) struct Rejection<'a> {
    pub action: Action,
    pub forget: Option<&'a str>,
}

pub(super) trait Published {
    fn key(&self) -> Key<'_>;
    fn forget_on_accept(&self) -> Option<&str>;
    fn reject(&self, code: &str, expected: Option<u64>, received: Option<u64>) -> Rejection<'_>;
}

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

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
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
pub(super) fn match_results(
    batch: &[&impl Published],
    results: Vec<Reply>,
) -> Result<Receipt, String> {
    let decisions = wire::validate(batch, results)?;
    let mut receipt = Receipt::default();
    for (publication, decision) in batch.iter().zip(decisions) {
        let item = publication.key();
        let deleted = item.op == Operation::Delete;
        let position = receipt.effects.revisions.len();
        match decision {
            wire::Decision::Accepted { revision, cursor } => {
                receipt.effects.revisions.push(Some(revision));
                receipt.accepted.push(Accepted {
                    entry_id: item.entry_id.to_owned(),
                    cursor,
                    deleted,
                });
                if let Some(id) = publication.forget_on_accept() {
                    receipt.effects.forget.push(id.to_owned());
                }
            }
            wire::Decision::Rejected {
                error,
                expected,
                received,
            } => {
                let Rejection { action, forget } =
                    publication.reject(&error.code, expected, received);
                if let Some(id) = forget {
                    receipt.effects.forget.push(id.to_owned());
                }
                receipt.effects.revisions.push(None);
                receipt.effects.repairs.push(RepairEffect {
                    index: position,
                    error,
                    action,
                });
                receipt.repairs.push_back(Repair {
                    action,
                    entry_id: item.entry_id.to_owned(),
                    base_revision: item.base_revision,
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

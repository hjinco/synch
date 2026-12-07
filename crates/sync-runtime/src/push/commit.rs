use super::{Mutation, Rejection, RejectionInput, rejection};
use crate::{
    Operation,
    push::run::{Accepted, PushRun, Rejected},
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

use super::ports::MAX_SAFE_REVISION as MAX_SAFE_INTEGER;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub(super) mutation_id: String,
    pub(super) entry_id: String,
    #[serde(flatten)]
    pub(super) mutation: Mutation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    mutation_id: String,
    entry_id: String,
    status: String,
    revision: Option<u64>,
    cursor: Option<u64>,
    code: Option<String>,
    expected: Option<u64>,
    received: Option<u64>,
}

#[derive(Default)]
pub struct Receipt {
    effects: Effects,
    repairs: VecDeque<Repair>,
    accepted: Vec<Accepted>,
}

/// Produced only after validating the complete server response. Indices refer
/// to the original request order, except reply which indexes the wire response.
#[derive(Default)]
pub(super) struct Effects {
    pub revisions: Vec<Option<u64>>,
    pub forget: Vec<String>,
    pub repairs: Vec<RepairEffect>,
}

pub(super) struct RepairEffect {
    pub index: usize,
    pub reply: usize,
    pub action: Action,
}

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Action {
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
pub fn match_results(batch: Vec<Request>, results: Vec<Reply>) -> Result<Receipt, String> {
    let mut by_id = HashMap::new();
    for (index, result) in results.into_iter().enumerate() {
        if by_id
            .insert(result.mutation_id.clone(), (index, result))
            .is_some()
        {
            return Err("Duplicate push commit result.".into());
        }
    }
    let mut receipt = Receipt::default();
    for item in batch {
        let (index, result) = by_id
            .remove(&item.mutation_id)
            .ok_or_else(|| format!("Commit batch did not include {}.", item.mutation_id))?;
        if result.entry_id != item.entry_id {
            return Err("Push commit result belongs to another entry.".into());
        }
        let safe = |n: &u64| *n <= MAX_SAFE_INTEGER;
        let deleted = item.mutation.op == Operation::Delete;
        let base_revision = item.mutation.base_revision;
        let blob_id = item.mutation.blob_id.clone();
        let position = receipt.effects.revisions.len();
        match result.status.as_str() {
            "accepted" => {
                // The encrypted metadata authenticates exactly the next revision.
                if item.mutation.base_revision >= MAX_SAFE_INTEGER
                    || result.revision != Some(item.mutation.base_revision + 1)
                {
                    return Err("Invalid accepted push revision.".into());
                }
                let cursor = result
                    .cursor
                    .filter(safe)
                    .ok_or("Invalid accepted push cursor.")?;
                receipt.effects.revisions.push(result.revision);
                receipt.accepted.push(Accepted {
                    entry_id: item.entry_id,
                    cursor,
                    deleted,
                });
                if !deleted {
                    receipt.effects.forget.extend(blob_id);
                }
            }
            "rejected" => {
                let rejection = rejection(RejectionInput {
                    mutation: item.mutation,
                    code: result.code.ok_or("Invalid push commit result.")?,
                    expected: result.expected.filter(safe),
                    received: result.received.filter(safe),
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
                    reply: index,
                    action,
                });
                receipt.repairs.push_back(Repair {
                    action,
                    entry_id: item.entry_id,
                    base_revision,
                });
            }
            _ => return Err("Invalid push commit result.".into()),
        }
    }
    if !by_id.is_empty() {
        return Err("Unexpected push commit result.".into());
    }
    Ok(receipt)
}

/// A rename may reuse the deleted path. Only a different tracked owner makes
/// it safe to send a deletion while a file is present there.
pub fn verify_delete(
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

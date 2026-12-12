use super::{Mutation, Rejection, RejectionInput, rejection};
use crate::{
    Operation,
    push::run::{Accepted, PushRun, Rejected},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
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
pub struct BatchReply {
    pub results: Vec<Reply>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    mutation_id: String,
    entry_id: String,
    #[serde(flatten)]
    outcome: Outcome,
}

// Read only fields relevant to this status. Invalid numbers stay untrusted
// until the complete batch has been matched against its original requests.
#[derive(Deserialize)]
#[serde(
    tag = "status",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Outcome {
    Accepted {
        #[serde(default)]
        revision: Value,
        #[serde(default)]
        cursor: Value,
    },
    Rejected {
        #[serde(default)]
        code: Value,
        #[serde(default)]
        message: Value,
        #[serde(default)]
        expected_base_revision: Value,
        #[serde(default)]
        received_base_revision: Value,
        #[serde(default)]
        details: Value,
    },
    #[serde(other)]
    Invalid,
}

#[derive(Debug, Default)]
pub struct ServerRejection {
    pub code: String,
    pub message: String,
}

// Never coerce a string or an unsafe revision into a write or conflict decision.
// Only absent or null top-level fields fall back to the older nested format.
fn revision(value: &Value, nested: &Value) -> Option<u64> {
    let value = if value.is_null() { nested } else { value };
    value.as_u64().filter(|n| *n <= MAX_SAFE_INTEGER)
}

#[derive(Default)]
pub struct Receipt {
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
    for result in results {
        if by_id.insert(result.mutation_id.clone(), result).is_some() {
            return Err("Duplicate push commit result.".into());
        }
    }
    let mut receipt = Receipt::default();
    for item in batch {
        let result = by_id
            .remove(&item.mutation_id)
            .ok_or_else(|| format!("Commit batch did not include {}.", item.mutation_id))?;
        if result.entry_id != item.entry_id {
            return Err("Push commit result belongs to another entry.".into());
        }
        let deleted = item.mutation.op == Operation::Delete;
        let base_revision = item.mutation.base_revision;
        let blob_id = item.mutation.blob_id.clone();
        let position = receipt.effects.revisions.len();
        match result.outcome {
            Outcome::Accepted { revision, cursor } => {
                let revision = revision.as_u64();
                // The encrypted metadata authenticates exactly the next revision.
                if item.mutation.base_revision >= MAX_SAFE_INTEGER
                    || revision != Some(item.mutation.base_revision + 1)
                {
                    return Err("Invalid accepted push revision.".into());
                }
                let cursor = cursor
                    .as_u64()
                    .filter(|n| *n <= MAX_SAFE_INTEGER)
                    .ok_or("Invalid accepted push cursor.")?;
                receipt.effects.revisions.push(revision);
                receipt.accepted.push(Accepted {
                    entry_id: item.entry_id,
                    cursor,
                    deleted,
                });
                if !deleted {
                    receipt.effects.forget.extend(blob_id);
                }
            }
            Outcome::Rejected {
                code,
                message,
                expected_base_revision,
                received_base_revision,
                details,
            } => {
                let error = ServerRejection {
                    code: code.as_str().ok_or("Invalid push commit result.")?.into(),
                    message: message.as_str().unwrap_or_default().into(),
                };
                let rejection = rejection(RejectionInput {
                    mutation: item.mutation,
                    code: error.code.clone(),
                    expected: revision(&expected_base_revision, &details["expectedBaseRevision"]),
                    received: revision(&received_base_revision, &details["receivedBaseRevision"]),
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
            Outcome::Invalid => return Err("Invalid push commit result.".into()),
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

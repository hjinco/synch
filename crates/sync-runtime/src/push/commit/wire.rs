//! Commit request serialization and decoding of current and legacy acknowledgements.
use super::{MAX_SAFE_INTEGER, Publication, Request, ServerRejection};
use crate::Operation;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

/// The complete server-visible projection of a queued mutation. The path and
/// content hash travel inside the authenticated metadata envelope.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireMutation<'a> {
    mutation_id: &'a str,
    entry_id: &'a str,
    op: Operation,
    base_revision: u64,
    blob_id: Option<&'a str>,
    encrypted_metadata: &'a str,
}

impl Publication {
    pub(in crate::push) fn wire<'a>(&'a self, encrypted_metadata: &'a str) -> WireMutation<'a> {
        let request = self.request();
        WireMutation {
            mutation_id: &request.mutation_id,
            entry_id: &request.entry_id,
            op: request.mutation.op,
            base_revision: request.mutation.base_revision,
            blob_id: request.mutation.blob_id.as_deref(),
            encrypted_metadata,
        }
    }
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

// Never coerce a string or an unsafe revision into a write or conflict decision.
// Only absent or null top-level fields fall back to the older nested format.
fn revision(value: &Value, nested: &Value) -> Option<u64> {
    let value = if value.is_null() { nested } else { value };
    value.as_u64().filter(|n| *n <= MAX_SAFE_INTEGER)
}

pub(super) enum Decision {
    Accepted {
        revision: u64,
        cursor: u64,
    },
    Rejected {
        error: ServerRejection,
        expected: Option<u64>,
        received: Option<u64>,
    },
}

impl Reply {
    /// Entry identified by a successful wire acknowledgement, before local application.
    pub fn acknowledgement(&self) -> Option<(&str, u64)> {
        match &self.outcome {
            Outcome::Accepted { cursor, .. } => Some((&self.entry_id, cursor.as_u64()?)),
            _ => None,
        }
    }
}

impl Outcome {
    /// Call only after matching both identities to the submitted request.
    fn for_base(self, base: u64) -> Result<Decision, &'static str> {
        match self {
            Outcome::Accepted { revision, cursor } => {
                // The encrypted metadata authenticates exactly the next revision.
                let revision = revision
                    .as_u64()
                    .filter(|revision| base < MAX_SAFE_INTEGER && *revision == base + 1)
                    .ok_or("Invalid accepted push revision.")?;
                let cursor = cursor
                    .as_u64()
                    .filter(|n| *n <= MAX_SAFE_INTEGER)
                    .ok_or("Invalid accepted push cursor.")?;
                Ok(Decision::Accepted { revision, cursor })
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
                Ok(Decision::Rejected {
                    error,
                    expected: revision(&expected_base_revision, &details["expectedBaseRevision"]),
                    received: revision(&received_base_revision, &details["receivedBaseRevision"]),
                })
            }
            Outcome::Invalid => Err("Invalid push commit result."),
        }
    }
}

/// Match by mutation ID, then check the entry and base revision against the
/// original submission. Only a complete batch yields decisions, in request order.
pub(super) fn validate(batch: &[Request], results: Vec<Reply>) -> Result<Vec<Decision>, String> {
    let mut by_id = HashMap::with_capacity(results.len());
    for result in results {
        if by_id
            .insert(result.mutation_id, (result.entry_id, result.outcome))
            .is_some()
        {
            return Err("Duplicate push commit result.".into());
        }
    }
    let mut decisions = Vec::with_capacity(batch.len());
    for item in batch {
        let (entry_id, outcome) = by_id
            .remove(&item.mutation_id)
            .ok_or_else(|| format!("Commit batch did not include {}.", item.mutation_id))?;
        if entry_id != item.entry_id {
            return Err("Push commit result belongs to another entry.".into());
        }
        decisions.push(outcome.for_base(item.mutation.base_revision)?);
    }
    if !by_id.is_empty() {
        return Err("Unexpected push commit result.".into());
    }
    Ok(decisions)
}

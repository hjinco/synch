//! Match acknowledgements by mutation and entry before applying any effect.
use sync_content::Operation;
/// Borrow the identity used for both local checks and reply matching.
/// Only a verified publication can enter a commit batch.
#[derive(Clone, Copy)]
pub(crate) struct Key<'a> {
    pub mutation_id: &'a str,
    pub entry_id: &'a str,
    pub base_revision: u64,
    pub op: Operation,
}

#[derive(Debug, Default)]
pub struct ServerRejection {
    pub code: String,
    pub message: String,
}

/// Only a matched commit rejection can authorize a new upload. A transport
/// failure or an unknown code leaves the original dispatch available for retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CommitFailure {
    Stale,
    Quota,
    Retry,
    Rebuild,
    CancelAndRebuild,
    Permanent,
}

impl CommitFailure {
    pub(crate) fn classify(code: &str) -> Self {
        match code {
            "stale_revision" => Self::Stale,
            "quota_exceeded" => Self::Quota,
            "upload_not_sealed" => Self::CancelAndRebuild,
            "upload_expired" | "invalid_upload" | "upload_closed" | "upload_not_found" => {
                Self::Rebuild
            }
            "mutation_conflict" | "metadata_too_large" | "invalid_reference"
            | "version_mismatch" => Self::Permanent,
            _ => Self::Retry,
        }
    }

    pub(crate) fn needs_rebuild(self) -> bool {
        matches!(self, Self::Rebuild | Self::CancelAndRebuild)
    }
}

use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use sync_platform::MAX_SAFE_INTEGER;

#[derive(Deserialize)]
pub struct BatchReply {
    pub results: Vec<Reply>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    mutation_id: String,
    entry_id: String,
    #[serde(default)]
    restored_from_version_id: Value,
    #[serde(default)]
    restored_from_revision: Value,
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

pub(crate) enum Decision {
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

impl BatchReply {
    /// An ambiguous result cannot acknowledge a restore. Independent
    /// mutations in the same response can still be confirmed.
    pub(crate) fn unique_replies(self) -> HashMap<String, Option<Reply>> {
        let mut replies = HashMap::new();
        for reply in self.results {
            let slot = replies.entry(reply.mutation_id.clone());
            slot.and_modify(|previous| *previous = None)
                .or_insert(Some(reply));
        }
        replies
    }
}

impl Reply {
    pub(crate) fn restore(
        self,
        entry: &str,
        mutation: &str,
        base: u64,
        version: &str,
        source: u64,
    ) -> Result<Result<u64, ServerRejection>, &'static str> {
        if matches!(self.outcome, Outcome::Accepted { .. })
            && (self.restored_from_version_id.as_str() != Some(version)
                || self.restored_from_revision.as_u64() != Some(source))
        {
            return Err("Mismatched restore acknowledgement");
        }
        self.single(entry, mutation, base)
    }

    pub(crate) fn single(
        self,
        entry: &str,
        mutation: &str,
        base: u64,
    ) -> Result<Result<u64, ServerRejection>, &'static str> {
        if self.entry_id != entry || self.mutation_id != mutation {
            return Err("Mismatched block acknowledgement");
        }
        match self.outcome.for_base(base)? {
            // A replay may precede the local checkpoint, but every v3
            // publication has a positive sequence number.
            Decision::Accepted { cursor: 0, .. } => Err("Invalid accepted block cursor"),
            Decision::Accepted { cursor, .. } => Ok(Ok(cursor)),
            // A stale v3 decision reopens the exact Committing journal. A
            // missing or malformed base cannot authorize that transition.
            Decision::Rejected {
                error,
                received: None,
                ..
            } if error.code == "stale_revision" => {
                Err("Missing or invalid rejected block base revision")
            }
            Decision::Rejected { error, .. } => Ok(Err(error)),
        }
    }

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
                let received = revision(&received_base_revision, &details["receivedBaseRevision"]);
                // Reversed stale revisions can discard a pending deletion.
                // Only the submitted base can authorize a conflict repair.
                if error.code == "stale_revision" && received.is_some_and(|n| n != base) {
                    return Err("Push rejection belongs to another base revision.");
                }
                Ok(Decision::Rejected {
                    error,
                    expected: revision(&expected_base_revision, &details["expectedBaseRevision"]),
                    received,
                })
            }
            Outcome::Invalid => Err("Invalid push commit result."),
        }
    }
}

/// Match by mutation ID, then check the entry and base revision against the
/// original submission. Only a complete batch yields decisions, in request order.
pub(crate) fn validate<'a>(
    batch: impl ExactSizeIterator<Item = Key<'a>>,
    results: Vec<Reply>,
) -> Result<Vec<Decision>, String> {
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
            .remove(item.mutation_id)
            .ok_or_else(|| format!("Commit batch did not include {}.", item.mutation_id))?;
        if entry_id != item.entry_id {
            return Err("Push commit result belongs to another entry.".into());
        }
        decisions.push(outcome.for_base(item.base_revision)?);
    }
    if !by_id.is_empty() {
        return Err("Unexpected push commit result.".into());
    }
    Ok(decisions)
}

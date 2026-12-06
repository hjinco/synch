use crate::Operation;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub entry_id: String,
    pub blocked: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushInput {
    pub candidates: Vec<Candidate>,
    pub deferred: HashSet<String>,
    pub in_flight: HashSet<String>,
    pub limit: usize,
    pub priority: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPlan {
    pub load_regular: bool,
    pub entry_ids: Vec<String>,
}

pub fn plan_push(input: PushInput) -> PushPlan {
    let mut ready = input
        .candidates
        .into_iter()
        .filter(|item| !item.blocked && !input.deferred.contains(&item.entry_id))
        .peekable();
    // A priority owner already in flight must finish before regular work starts.
    let load_regular = input.priority && ready.peek().is_none();
    let entry_ids = ready
        .map(|item| item.entry_id)
        .filter(|id| !input.in_flight.contains(id))
        .take(input.limit)
        .collect();
    PushPlan {
        load_regular,
        entry_ids,
    }
}

pub fn batch_size(
    ready: usize,
    timer_expired: bool,
    finished: bool,
    waiting_for_memory: bool,
) -> usize {
    const MAX_COMMIT_MUTATIONS: usize = 100;
    // Committing releases reservations that can block all remaining readers.
    if timer_expired || finished || waiting_for_memory || ready >= MAX_COMMIT_MUTATIONS {
        ready.min(MAX_COMMIT_MUTATIONS)
    } else {
        0
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mutation {
    pub op: Operation,
    pub base_revision: u64,
    pub blob_id: Option<String>,
    pub base_blob_id: Option<String>,
    pub hash: Option<String>,
    pub base_hash: Option<String>,
}

impl Mutation {
    fn references_base(&self) -> bool {
        self.op == Operation::Upsert
            && self.base_revision > 0
            && self.blob_id.is_some()
            && self.blob_id == self.base_blob_id
            && self.hash.is_some()
            && self.hash == self.base_hash
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadInput {
    pub mutation: Mutation,
    pub oversized: bool,
    pub cached_hash: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadPlan {
    pub reuse_base: bool,
    pub block_oversized: bool,
}

pub fn plan_upload(input: UploadInput) -> UploadPlan {
    UploadPlan {
        reuse_base: input.mutation.references_base(),
        block_oversized: input.oversized
            && input.cached_hash.is_some()
            && input.cached_hash == input.mutation.hash,
    }
}

#[derive(Deserialize)]
pub struct RejectionInput {
    pub mutation: Mutation,
    pub code: String,
    pub expected: Option<u64>,
    pub received: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Rejection {
    Stale,
    Conflict,
    ReplaceBase,
    Fail,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectionPlan {
    pub action: Rejection,
    pub forget_blob: bool,
}

pub fn plan_rejection(input: RejectionInput) -> RejectionPlan {
    let forget_blob = matches!(input.code.as_str(), "blob_not_staged" | "blob_not_found");
    let action = match (input.code.as_str(), input.expected, input.received) {
        ("stale_revision", Some(expected), Some(received)) if expected > received => {
            Rejection::Stale
        }
        ("stale_revision", Some(expected), Some(received)) if expected < received => {
            Rejection::Conflict
        }
        _ if forget_blob && input.mutation.references_base() => Rejection::ReplaceBase,
        _ => Rejection::Fail,
    };
    RejectionPlan {
        action,
        forget_blob,
    }
}

use crate::Operation;
use serde::{Deserialize, Serialize};
pub mod acceptance;
pub mod blocked;
pub mod commit;
mod driver;
pub mod ports;
pub mod prepare;
mod queue;
mod run;
pub mod service;
pub use queue::Candidate;
use run::Prepared;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Mutation {
    op: Operation,
    base_revision: u64,
    blob_id: Option<String>,
    base_blob_id: Option<String>,
    hash: Option<String>,
    base_hash: Option<String>,
}

#[derive(Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Base {
    revision: u64,
    deleted: bool,
    blob_id: Option<String>,
    hash: Option<String>,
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
struct RejectionInput {
    mutation: Mutation,
    code: String,
    expected: Option<u64>,
    received: Option<u64>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Rejection {
    Stale,
    Conflict,
    ReplaceBase,
    ForgetAndFail,
    Fail,
}

fn rejection(input: RejectionInput) -> Rejection {
    match (input.code.as_str(), input.expected, input.received) {
        ("stale_revision", Some(expected), Some(received)) if expected > received => {
            Rejection::Stale
        }
        ("stale_revision", Some(expected), Some(received)) if expected < received => {
            Rejection::Conflict
        }
        ("blob_not_staged" | "blob_not_found", _, _) if input.mutation.references_base() => {
            Rejection::ReplaceBase
        }
        ("blob_not_staged" | "blob_not_found", _, _) => Rejection::ForgetAndFail,
        _ => Rejection::Fail,
    }
}

#[cfg(test)]
mod tests;

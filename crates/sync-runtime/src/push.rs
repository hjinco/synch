pub mod adapter;
pub mod storage;
use crate::Operation;
use serde::{Deserialize, Serialize};
use sync_content::{ContentIdentity, MissingContent};
mod acceptance;
pub(crate) mod admission;
pub mod blocked;
pub mod commit;
mod driver;
pub mod payload;
pub mod ports;
mod prepare;
pub(crate) mod progress;
mod queue;
mod run;
pub(crate) mod service;
pub(crate) mod uploads;
pub mod workspace;
use queue::Candidate;
use run::Completion;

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

impl Mutation {
    fn identity(&self) -> Result<ContentIdentity<'_>, MissingContent> {
        ContentIdentity::whole_v2(self.blob_id.as_deref(), self.hash.as_deref())
    }

    /// Only a committed base can authorize skipping the upload.
    fn references_base(&self) -> bool {
        self.op == Operation::Upsert
            && self.base_revision > 0
            && self.identity().is_ok_and(|identity| {
                ContentIdentity::whole_v2(self.base_blob_id.as_deref(), self.base_hash.as_deref())
                    == Ok(identity)
            })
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

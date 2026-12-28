//! Whole-file upload, retry and publication rules for legacy sessions.
//! The queue owns admission and ordering. Only this module turns a verified
//! base or completed upload into a v2 wire mutation.
use super::commit::{Action, Key, Published, Rejection};
use serde::Deserialize;
use sync_content::Operation;
use sync_content::{ContentIdentity, ContentRef, MissingContent};
use uploads::{PublicationProof, ReadyContent};

pub(super) mod adapter;
pub(super) mod admission;
pub mod payload;
pub(super) mod prepare;
mod repair;
mod stage;
pub(super) mod uploads;
mod wire;
pub(super) use stage::{Open, Staged, WholeFile};
pub use wire::WireMutation;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Mutation {
    pub op: Operation,
    pub base_revision: u64,
    pub blob_id: Option<String>,
    pub base_blob_id: Option<String>,
    pub hash: Option<String>,
    pub base_hash: Option<String>,
}

impl Mutation {
    pub(super) fn identity(&self) -> Result<ContentIdentity<'_>, MissingContent> {
        ContentIdentity::whole_v2(self.blob_id.as_deref(), self.hash.as_deref())
    }

    /// Only a committed base can authorize skipping the upload.
    pub(super) fn references_base(&self) -> bool {
        self.op == Operation::Upsert
            && self.base_revision > 0
            && self.identity().is_ok_and(|identity| {
                ContentIdentity::whole_v2(self.base_blob_id.as_deref(), self.base_hash.as_deref())
                    == Ok(identity)
            })
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Request {
    pub mutation_id: String,
    pub entry_id: String,
    #[serde(flatten)]
    pub mutation: Mutation,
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
                let identity = mutation
                    .identity()
                    .map_err(|_| "Missing staged content identity.")?;
                if request.mutation_id != content.mutation_id
                    || request.entry_id != content.entry_id
                    || mutation.base_revision != content.base_revision
                    || identity.blob_id() != id
                    || identity.hash() != content.hash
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

impl Request {
    pub(super) fn key(&self) -> Key<'_> {
        Key {
            mutation_id: &self.mutation_id,
            entry_id: &self.entry_id,
            base_revision: self.mutation.base_revision,
            op: self.mutation.op,
        }
    }
}

impl Published for Publication {
    fn key(&self) -> Key<'_> {
        self.request().key()
    }

    fn forget_on_accept(&self) -> Option<&str> {
        self.request().mutation.blob_id.as_deref()
    }

    fn reject(&self, code: &str, expected: Option<u64>, received: Option<u64>) -> Rejection<'_> {
        let mutation = &self.request().mutation;
        let mut forget = None;
        let action = match (code, expected, received) {
            ("stale_revision", Some(expected), Some(received)) if expected > received => {
                Action::Stale
            }
            ("stale_revision", Some(expected), Some(received)) if expected < received => {
                if mutation.op == Operation::Delete {
                    Action::Clear
                } else {
                    Action::Copy
                }
            }
            ("blob_not_staged" | "blob_not_found", _, _) => {
                forget = mutation.blob_id.as_deref();
                if mutation.references_base() {
                    Action::Replace
                } else {
                    Action::Fail
                }
            }
            _ => Action::Fail,
        };
        Rejection { action, forget }
    }
}

#[cfg(test)]
pub(super) mod tests;

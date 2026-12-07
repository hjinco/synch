use super::{Base, Mutation};
use crate::{
    Operation,
    local::{Local, Stat},
    rules,
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    #[serde(flatten)]
    pub(super) request: Box<super::commit::Request>,
    path: String,
    metadata_hash: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Delete,
    Block,
    Upload {
        reuse_base: bool,
        retain_ciphertext: bool,
    },
}

/// Deletes must still be able to remove a legacy incompatible path. An upsert
/// must authenticate its content identity before the host reads any bytes.
pub(super) fn inspect(input: &Input) -> Result<Action, String> {
    let mutation = &input.request.mutation;
    if mutation.op == Operation::Delete {
        return Ok(Action::Delete);
    }
    if !rules::portable(&input.path) {
        return Ok(Action::Block);
    }
    let id = &input.request.mutation_id;
    if mutation.blob_id.as_deref().is_none_or(str::is_empty) {
        return Err(format!("Upsert mutation {id} is missing a blobId."));
    }
    if mutation.hash.as_deref().is_none_or(str::is_empty) {
        return Err(format!("Upsert mutation {id} is missing a hash."));
    }
    if input.metadata_hash != mutation.hash {
        return Err(format!(
            "Upsert mutation {id} metadata hash does not match."
        ));
    }
    Ok(Action::Upload {
        reuse_base: mutation.references_base(),
        retain_ciphertext: rules::auto_merge(&input.path),
    })
}

#[derive(Deserialize)]
pub struct Oversized {
    path: String,
    hash: String,
    local: Option<Local>,
    stat: Stat,
}

pub fn block_oversized(input: Oversized) -> bool {
    input
        .local
        .as_ref()
        .and_then(|local| local.cached_hash(&input.path, input.stat))
        == Some(input.hash.as_str())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Changed {
    mutation: Mutation,
    remote: Option<Base>,
    stored_bytes: u64,
    limit: u64,
}

#[derive(Serialize)]
pub struct Replacement {
    base: Base,
    blocked: bool,
}

/// A concurrent pull may have advanced the base while staging. Without a
/// remote snapshot retain the queued base, including older rows without base IDs.
pub fn replacement(input: Changed) -> Replacement {
    let m = input.mutation;
    Replacement {
        base: input.remote.unwrap_or(Base {
            revision: m.base_revision,
            deleted: false,
            blob_id: m.base_blob_id.or(m.blob_id),
            hash: m.base_hash.or(m.hash),
        }),
        blocked: input.limit != 0 && input.stored_bytes > input.limit,
    }
}

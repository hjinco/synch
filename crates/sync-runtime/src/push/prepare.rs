use super::Mutation;
use crate::{Operation, local::Stat, mutation::Row, rules};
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
    local: Option<Row>,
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
pub struct ChangedFile {
    mutation: Mutation,
    remote: Option<Row>,
    stored_bytes: u64,
    limit: u64,
    entry_id: String,
    path: String,
    local_path: String,
    previous: Option<Row>,
    hash: String,
    plaintext_bytes: f64,
}

pub async fn replace_changed<W: crate::mutation::Writer>(
    io: &W,
    file: ChangedFile,
) -> Result<crate::mutation::Update, W::Error> {
    use crate::mutation::*;
    let ChangedFile {
        mutation,
        remote,
        stored_bytes,
        limit,
        entry_id,
        path,
        local_path,
        previous,
        hash,
        plaintext_bytes,
    } = file;
    // A concurrent pull can advance the base during staging. If it is absent,
    // retain the queued base, including older rows without explicit base IDs.
    let row = remote.unwrap_or(Row {
        revision: Some(mutation.base_revision),
        blob_id: mutation.base_blob_id.or(mutation.blob_id),
        hash: mutation.base_hash.or(mutation.hash),
        ..Default::default()
    });
    let mut update = prepare(
        io,
        &entry_id,
        &path,
        Some(&row),
        Edit::Upsert {
            local_path: &local_path,
            hash: &hash,
            previous: previous.as_ref(),
            stat: None,
        },
        None,
    )
    .await?;
    update.local.local_size = Some(plaintext_bytes);
    if limit != 0 && stored_bytes > limit {
        update.dirty.blocked = Some(Blocked {
            status: "blocked",
            blocked_reason: "file_too_large",
            blocked_encrypted_size_bytes: stored_bytes,
            blocked_max_file_size_bytes: limit,
        });
    }
    Ok(update.into())
}

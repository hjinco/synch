use super::blocked::UploadBlock;
use crate::{Operation, rules};
use serde::Deserialize;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    #[serde(flatten)]
    pub(super) request: Box<super::commit::Request>,
    pub(super) path: String,
    pub(super) metadata_hash: Option<String>,
}

impl Input {
    pub fn new(
        request: super::commit::Request,
        path: String,
        metadata_hash: Option<String>,
    ) -> Self {
        Self {
            request: Box::new(request),
            path,
            metadata_hash,
        }
    }
    pub fn blob_id(&self) -> Option<&str> {
        self.request.mutation.blob_id.as_deref()
    }
    pub fn request(&self) -> &super::commit::Request {
        &self.request
    }
    /// The authenticated vault path.
    pub fn path(&self) -> &str {
        &self.path
    }
    pub fn hash(&self) -> Option<&str> {
        self.request.mutation.hash.as_deref()
    }
    pub fn entry_id(&self) -> &str {
        &self.request.entry_id
    }
}

#[derive(Debug, PartialEq)]
pub(super) enum Action<'a> {
    Delete,
    Block(UploadBlock),
    Upload(UploadPlan<'a>),
}

/// Only an authenticated upsert has a content identity. Pass that identity
/// through staging without looking it up again from the optional wire fields.
#[derive(Debug, PartialEq)]
pub(crate) struct UploadPlan<'a> {
    pub path: &'a str,
    pub blob_id: &'a str,
    pub hash: &'a str,
    pub reuse_base: bool,
    pub retain_ciphertext: bool,
}

/// Deletes must still be able to remove a legacy incompatible path. An upsert
/// must authenticate its content identity before the host reads any bytes.
pub(super) fn inspect(input: &Input) -> Result<Action<'_>, String> {
    let mutation = &input.request.mutation;
    if mutation.op == Operation::Delete {
        return Ok(Action::Delete);
    }
    if !rules::portable(&input.path) {
        return Ok(Action::Block(UploadBlock::IncompatiblePath));
    }
    let id = &input.request.mutation_id;
    let Some(blob_id) = input.blob_id().filter(|s| !s.is_empty()) else {
        return Err(format!("Upsert mutation {id} is missing a blobId."));
    };
    let Some(hash) = input.hash().filter(|s| !s.is_empty()) else {
        return Err(format!("Upsert mutation {id} is missing a hash."));
    };
    if input.metadata_hash != mutation.hash {
        return Err(format!(
            "Upsert mutation {id} metadata hash does not match."
        ));
    }
    Ok(Action::Upload(UploadPlan {
        path: input.path(),
        blob_id,
        hash,
        reuse_base: mutation.references_base(),
        retain_ciphertext: rules::auto_merge(&input.path),
    }))
}

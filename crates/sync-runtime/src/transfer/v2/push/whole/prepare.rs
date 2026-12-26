use crate::transfer::v2::push::acceptance::Acknowledgement;
use crate::transfer::v2::push::blocked::Reason;
use serde::Deserialize;
use sync_content::Operation;
use sync_content::{ContentIdentity, MissingContent};
use sync_rules as rules;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    #[serde(flatten)]
    pub(in crate::transfer::v2::push) request: Box<super::Request>,
    pub(in crate::transfer::v2::push) path: String,
    pub(in crate::transfer::v2::push) metadata_hash: Option<String>,
}

impl crate::transfer::v2::push::workspace::CheckedFile for Input {
    fn key(&self) -> crate::transfer::v2::push::commit::Key<'_> {
        self.request.key()
    }
    fn path(&self) -> &str {
        &self.path
    }
}

impl Input {
    pub fn new(request: super::Request, path: String, metadata_hash: Option<String>) -> Self {
        Self {
            request: Box::new(request),
            path,
            metadata_hash,
        }
    }
    pub fn blob_id(&self) -> Option<&str> {
        self.request.mutation.blob_id.as_deref()
    }
    pub fn request(&self) -> &super::Request {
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
pub(in crate::transfer::v2::push) enum Action<'a> {
    Delete,
    Block(Reason),
    Upload(UploadPlan<'a>),
}

/// Only an authenticated upsert has a content identity. Pass that identity
/// through staging without looking it up again from the optional wire fields.
#[derive(Debug, PartialEq)]
pub(crate) struct UploadPlan<'a> {
    pub path: &'a str,
    pub identity: ContentIdentity<'a>,
    pub reuse_base: bool,
    pub retain_ciphertext: bool,
}

/// Deletes must still be able to remove a legacy incompatible path. An upsert
/// must authenticate its content identity before the host reads any bytes.
pub(in crate::transfer::v2::push) fn inspect(input: &Input) -> Result<Action<'_>, String> {
    let mutation = &input.request.mutation;
    if mutation.op == Operation::Delete {
        if input.metadata_hash.is_some() {
            return Err("Delete metadata must not contain a hash.".into());
        }
        return Ok(Action::Delete);
    }
    if !rules::portable(&input.path) {
        return Ok(Action::Block(Reason::IncompatiblePath));
    }
    let id = &input.request.mutation_id;
    let identity = mutation.identity().map_err(|missing| {
        let field = match missing {
            MissingContent::BlobId => "blobId",
            MissingContent::Hash => "hash",
        };
        format!("Upsert mutation {id} is missing a {field}.")
    })?;
    if input.metadata_hash.as_deref() != Some(identity.hash()) {
        return Err(format!(
            "Upsert mutation {id} metadata hash does not match."
        ));
    }
    Ok(Action::Upload(UploadPlan {
        path: input.path(),
        identity,
        reuse_base: mutation.references_base(),
        retain_ciphertext: rules::cache_merge_base(&input.path),
    }))
}

impl Input {
    pub(in crate::transfer::v2::push) fn acknowledgement(
        &self,
        accepted_revision: u64,
        accepted_at: u64,
    ) -> Acknowledgement {
        let request = &self.request;
        let mutation = &request.mutation;
        Acknowledgement {
            entry_id: request.entry_id.clone(),
            mutation_id: request.mutation_id.clone(),
            op: mutation.op,
            hash: mutation.hash.clone(),
            path: self.path.clone(),
            accepted_revision,
            accepted_at,
            remote_blob_id: if mutation.op == Operation::Delete {
                None
            } else {
                mutation.blob_id.clone()
            },
            local_hash: mutation.hash.clone(),
        }
    }
}

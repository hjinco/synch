//! Serialize only authenticated revision fields and one kind of evidence.
//! A rename and a deletion have no transfer. A restore always names a version.
use serde::Serialize;
use sync_content::{
    ContentRef, Operation,
    v3::{Id, SealedRevision},
};

#[derive(Clone, Copy)]
pub enum Proof {
    Transfer(Id),
    Restore(Id),
    MetadataOnly,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct V3Mutation<'a> {
    mutation_id: Id,
    entry_id: Id,
    base_revision: u64,
    op: Operation,
    content_ref: Option<ContentRef<Id>>,
    encrypted_metadata: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    transfer_id: Option<Id>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version_id: Option<Id>,
}

impl<'a> V3Mutation<'a> {
    pub fn new(
        mutation_id: Id,
        sealed: &'a SealedRevision,
        proof: Proof,
    ) -> Result<Self, &'static str> {
        let revision = sealed.revision();
        let (transfer_id, version_id) = match proof {
            Proof::Transfer(id) => {
                if !matches!(
                    revision.content_ref,
                    Some(ContentRef::Block(_) | ContentRef::Manifest(_))
                ) {
                    return Err("Transfer requires a block or manifest");
                }
                (Some(id), None)
            }
            Proof::Restore(id) => (None, Some(id)),
            Proof::MetadataOnly => (None, None),
        };
        Ok(Self {
            mutation_id,
            entry_id: revision.entry_id,
            base_revision: revision.revision - 1,
            op: revision.op,
            content_ref: revision.content_ref,
            encrypted_metadata: sealed.wire(),
            transfer_id,
            version_id,
        })
    }
}

use super::Publication;
use serde::Serialize;
use sync_content::Operation;

/// The complete server-visible projection of a queued mutation. The path and
/// content hash travel inside the authenticated metadata envelope.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireMutation<'a> {
    mutation_id: &'a str,
    entry_id: &'a str,
    op: Operation,
    base_revision: u64,
    blob_id: Option<&'a str>,
    encrypted_metadata: &'a str,
}

impl Publication {
    pub(in crate::transfer::v2::push) fn wire<'a>(
        &'a self,
        encrypted_metadata: &'a str,
    ) -> WireMutation<'a> {
        let request = self.request();
        WireMutation {
            mutation_id: &request.mutation_id,
            entry_id: &request.entry_id,
            op: request.mutation.op,
            base_revision: request.mutation.base_revision,
            blob_id: request.mutation.blob_id.as_deref(),
            encrypted_metadata,
        }
    }
}

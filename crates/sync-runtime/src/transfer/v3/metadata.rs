//! Authenticate the revision independently of the storage catalog. An
//! unavailable key or future format can defer work. Authentication errors
//! must propagate even if the payload size is still unknown.
use super::*;
use sync_content::v3::{EncryptedRevision, MAX_INDEX_CIPHER, OVERHEAD};

pub(super) struct Opened {
    pub revision: Revision,
    pub meta: Metadata,
    // Legacy deletions have different path ownership rules after upgrade.
    pub legacy: bool,
}

impl Opened {
    pub fn whole(&self, stored: u64) -> Result<http::Whole, &'static str> {
        let Some(ContentRef::WholeV2(root)) = self.revision.content_ref else {
            return Err("Expected a whole root");
        };
        let object = http::Whole::new(
            self.revision.entry_id,
            self.revision.revision,
            root,
            stored,
            self.meta.sha256,
        )?;
        if self.meta.length.is_some_and(|n| n != object.length()) {
            return Err("Conflicting legacy length");
        }
        Ok(object)
    }

    pub fn block_file(&self, stored: u64) -> Result<FileDigest, &'static str> {
        let file = self.meta.file().ok_or("Missing authenticated digest")?;
        let valid = match self.revision.content_ref {
            Some(ContentRef::Block(_)) => stored == file.length + OVERHEAD as u64,
            Some(ContentRef::Manifest(_)) => {
                (OVERHEAD as u64 + 1..=MAX_INDEX_CIPHER as u64).contains(&stored)
            }
            _ => false,
        };
        valid.then_some(file).ok_or("Invalid root size")
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn open_metadata(
        &self,
        revision: Revision,
        deletion_blob: Option<&str>,
        wire: &str,
    ) -> Result<Option<Opened>, H::Error> {
        let envelope = match EncryptedRevision::parse(wire) {
            Ok(envelope) => envelope,
            Err(error) => {
                #[derive(serde::Deserialize)]
                struct Selector {
                    version: f64,
                }
                if wire.trim_start().starts_with('{')
                    && let Ok(selector) = serde_json::from_str::<Selector>(wire)
                {
                    if selector.version == 1. {
                        let meta = self.open_legacy(revision, deletion_blob, wire).await?;
                        return Ok(Some(Opened {
                            revision,
                            meta,
                            legacy: true,
                        }));
                    }
                    if selector.version > 2. && sync_platform::is_safe_size(selector.version) {
                        return Ok(None);
                    }
                }
                return Err(H::invalid(error));
            }
        };
        if envelope.key_version() != self.version {
            return Ok(None);
        }
        let meta = self
            .crypto(
                self.host
                    .cipher()
                    .v3(self.vault, self.version)
                    .open_revision(revision, &envelope),
            )
            .await?;
        Ok(Some(Opened {
            revision,
            meta,
            legacy: false,
        }))
    }

    async fn open_legacy(
        &self,
        revision: Revision,
        deletion_blob: Option<&str>,
        wire: &str,
    ) -> Result<Metadata, H::Error> {
        // Old senders sometimes included a blob ID in the authenticated
        // context of a delete. It never grants access to content.
        let root;
        let blob_id = match (revision.op, revision.content_ref) {
            (Operation::Upsert, Some(ContentRef::WholeV2(id))) => {
                root = id.to_string();
                Some(root.as_str())
            }
            (Operation::Delete, None) => {
                if let Some(id) = deletion_blob {
                    id.parse::<Id>().map_err(H::invalid)?;
                }
                deletion_blob
            }
            _ => return Err(H::invalid("Expected v3 metadata for block content")),
        };
        let context = sync_content::Context {
            entry_id: &revision.entry_id.to_string(),
            revision: revision.revision,
            op: revision.op,
            blob_id,
        };
        let meta = self
            .crypto(self.host.cipher().decrypt_metadata(wire, &context))
            .await?;
        if revision.op == Operation::Delete {
            if meta.hash.is_some() || meta.path.contains('\0') {
                return Err(H::invalid("Invalid legacy deletion metadata"));
            }
        } else if meta.path.contains('\0') {
            return Err(H::invalid("Invalid legacy file path"));
        }
        Ok(Metadata {
            path: meta.path,
            content_key_version: revision.content_ref.map(|_| self.version),
            length: None,
            sha256: meta
                .hash
                .as_deref()
                .map(crate::execution::mutation::parse_digest)
                .transpose()
                .map_err(H::invalid)?,
        })
    }
}

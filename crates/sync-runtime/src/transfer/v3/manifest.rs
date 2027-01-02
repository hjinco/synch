//! Transfer one manifest revision. Declaration records follow the lifetime
//! of their upload attempt. Retry ciphertext remains evictable.
use super::*;
use sync_content::v3::{
    MAX_INDEX_CIPHER, Manifest, Members, OVERHEAD, Page,
    plan::{self, Origin, Previous, Scope},
};
mod download;
mod lease;
mod stage;
pub use stage::{BufferedDownload, DownloadBuffer, Sink, Stage, Writes};
mod source;
mod transfer;
mod window;
pub use source::{Buffered, PagePlan, Reader, Scratch, SnapshotHost, Source};
use transfer::Transfer;

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn send_manifest(
        &self,
        target: &File,
        transfer: http::Upload,
        manifest: Manifest,
        origins: Vec<Origin>,
        source: &impl Source<Error = H::Error, Bytes = H::Bytes>,
        sending: Hold,
    ) -> Result<(), H::Error> {
        let mut upload = Transfer::new(self, target, transfer, &manifest, source);
        Box::pin(upload.run(&origins, sending)).await
    }

    pub(super) async fn plan_upload(
        &self,
        path: &str,
        scope: Scope,
        base: &BaseRow,
        source: &mut impl Source<Error = H::Error>,
    ) -> Result<plan::Root, H::Error> {
        let manifest;
        let info = base
            .v3
            .as_deref()
            .filter(|info| info.content_key_version == Some(self.version));
        let invalid = || H::invalid("Invalid previous file digest");
        let digest = || -> Result<FileDigest, H::Error> {
            let hash = base.hash.as_deref().ok_or_else(invalid)?;
            Ok(FileDigest {
                sha256: crate::execution::mutation::parse_digest(hash).map_err(H::invalid)?,
                length: info.and_then(|v| v.length).ok_or_else(invalid)?,
            })
        };
        let previous = match info.and_then(|v| v.content_ref) {
            Some(ContentRef::Block(id)) => {
                let file = digest()?;
                Some(Previous::Block(Block {
                    id,
                    length: file.length.try_into().map_err(|_| invalid())?,
                    sha256: file.sha256,
                }))
            }
            Some(ContentRef::Manifest(id)) => {
                let file = digest()?;
                let lease = lease::Lease::new(
                    self,
                    path,
                    Direction::Upload,
                    id,
                    scope.entry,
                    base.revision,
                )?;
                let result = lease.previous(file, source).await;
                manifest = lease.finish(result).await?;
                manifest.as_ref().map(|m| Previous::Manifest(id, m))
            }
            _ => None,
        };
        self.stage(ResourceStage::ReadAndHash, source.plan(scope, previous))
            .await
    }
}

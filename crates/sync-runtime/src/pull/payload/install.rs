//! Install content selected during preparation. Drop slot and merge borrows
//! before awaiting host I/O so callbacks can re-enter the runtime.
use super::{Host, Loaded, Payload, Prepared, PreparedSlot};
use crate::{
    pull::{DiskExpectation, ExpectedFile},
    recovery::host as recovery,
    vault,
};
use std::rc::Rc;

impl<H: Host> Payload<H> {
    pub(crate) async fn journal<R>(
        &self,
        host: &R,
        id: &str,
        expected: Option<&str>,
        pending: Option<&str>,
        local_path: Option<&str>,
        text: bool,
    ) -> Result<bool, H::Error>
    where
        R: recovery::BlobIo
            + recovery::JournalIo<H::Error, H::Bytes>
            + recovery::FileIo<
                Error = H::Error,
                Bytes = H::Bytes,
                Transfer = H::Transfer,
                Reservation = H::Reservation,
            >,
    {
        let blob = self.blob(id)?;
        let merge = blob.merge.borrow().clone();
        let merge_source = match merge.as_deref() {
            Some(Prepared::RemoteText { source }) => Some(source),
            _ => None,
        };
        recovery::install_download(
            host,
            recovery::Download {
                revision: &blob.revision,
                path: &blob.path,
                previous: blob.previous.as_ref(),
                bytes: &blob.bytes,
                transfer: &blob.transfer,
                ciphertext: blob.ciphertext.as_ref(),
            },
            recovery::InstallPlan {
                expected,
                pending,
                local_path,
                text,
                merge_source,
            },
            &self.reservation,
        )
        .await
    }
}

impl<H: Host> Loaded<H> {
    pub async fn replace<R>(&self, host: &R, local: bool) -> Result<bool, H::Error>
    where
        R: recovery::JournalIo<H::Error, H::Bytes>
            + recovery::FileIo<Error = H::Error, Bytes = H::Bytes, Transfer = H::Transfer>,
    {
        let merge = self.merge.borrow().clone();
        let (source, bytes, intent) = match (merge.as_deref(), local) {
            (
                Some(Prepared::Local {
                    source,
                    bytes,
                    intent,
                }),
                true,
            ) => (source, bytes, Some(intent.as_ref())),
            (Some(Prepared::RemoteText { source }), false) => (source, &self.bytes, None),
            _ => return Err(H::invalid("Missing conditional pull write")),
        };
        recovery::replace_text(host, &self.path, source, bytes, &self.transfer, intent).await
    }

    pub async fn preserve<R>(&self, host: &R, reservation: H::Reservation) -> Result<bool, H::Error>
    where
        R: recovery::Host<Error = H::Error, Bytes = H::Bytes, Reservation = H::Reservation>,
    {
        let merge = self.merge.borrow().clone();
        let Some(Prepared::KeepSource { bytes, intent }) = merge.as_deref() else {
            return Err(H::invalid("Missing preserved merge"));
        };
        recovery::preserve_merge(host, reservation, intent, bytes.clone()).await
    }

    pub async fn commit_merge<R: recovery::EntryWrites<H::Error>>(
        &self,
        host: &R,
    ) -> Result<(), H::Error> {
        let merge = self.merge.borrow().clone();
        let Some(Prepared::Local { intent, .. }) = merge.as_deref() else {
            return Err(H::invalid("Missing local merge"));
        };
        recovery::commit_merge(host, intent).await
    }
}

impl<H: Host> PreparedSlot<H> {
    pub fn payload(&self) -> Result<Rc<Payload<H>>, H::Error> {
        self.content.slot(self.slot)
    }
    pub async fn hash(&self, path: &str) -> Result<Option<String>, H::Error> {
        self.content.hash(self.slot, path).await
    }
    pub fn destination(&self, id: &str) -> Result<ExpectedFile, H::Error> {
        let blob = self.payload()?.blob(id)?;
        Ok(ExpectedFile {
            path: blob.path.clone(),
            hash: Some(blob.revision.blob.hash.clone()),
        })
    }
    pub async fn create_conflict_copy(
        &self,
        path: &str,
        writer: &impl vault::Writer<Bytes = H::Bytes, Error = H::Error>,
    ) -> Result<bool, H::Error> {
        let bytes = self
            .payload()?
            .copies
            .borrow()
            .get(path)
            .cloned()
            .ok_or_else(|| H::invalid("Missing conflict copy"))?;
        vault::create(writer, path, &bytes, &self.content.host.uuid()?).await
    }
    pub async fn install(
        &self,
        id: &str,
        expected: &DiskExpectation,
        writer: &impl vault::Writer<Bytes = H::Bytes, Error = H::Error>,
    ) -> Result<bool, H::Error> {
        use DiskExpectation::*;
        let payload = self.payload()?;
        let blob = payload.blob(id)?;
        let host = &self.content.host;
        let apply = async {
            let path = &blob.path;
            match expected {
                Absent => {
                    return vault::create_download(writer, path, &blob.bytes, &host.uuid()?).await;
                }
                Present(hash) => {
                    if !host.exists(path).await? {
                        return Ok(false);
                    }
                    let size = host.size(path).await?;
                    let (current, bytes) =
                        host.verified_read(path, size, &payload.reservation).await?;
                    if current != *hash {
                        return Ok(false);
                    }
                    if crate::rules::auto_merge(path)
                        && vault::can_replace_text(host, path, &bytes, &blob.bytes)?
                    {
                        return vault::replace(
                            writer,
                            path,
                            vault::Expected::Bytes(&bytes),
                            &blob.bytes,
                        )
                        .await;
                    }
                }
                Replica => (),
            }
            vault::write(writer, path, &blob.bytes).await?;
            Ok(true)
        };
        host.run_stage(&blob.transfer, "write", apply, |written| *written)
            .await
    }
}

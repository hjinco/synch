//! Install content selected during preparation. Drop slot and merge borrows
//! before awaiting host I/O so callbacks can re-enter the runtime.
use super::{Host, Loaded, Payload, Prepared, PreparedSlot, RecoveryFor};
use crate::{
    recovery::host as recovery,
    transfer::v2::pull::{DiskExpectation, ExpectedFile, JournalPlan},
};
use std::rc::Rc;
use sync_resources::memory::Reservation;
use sync_vault_io::{ContentInstaller, Writer};

impl<H: Host> Payload<H> {
    pub(crate) async fn journal(
        &self,
        host: &impl RecoveryFor<H>,
        plan: JournalPlan<'_>,
    ) -> Result<bool, H::Error> {
        let blob = self.blob(plan.entry_id)?;
        let merge = blob.merge.borrow().clone();
        let merge_source = match merge.as_deref() {
            Some(Prepared::RemoteText { source }) => Some(source),
            _ => None,
        };
        self.reservation
            .pin()?
            .scope(recovery::install_download(
                host,
                recovery::Download {
                    revision: &blob.revision,
                    path: &blob.path,
                    previous: blob.previous.as_ref(),
                    transfer: &blob.transfer,
                    ciphertext: blob.ciphertext.as_ref(),
                },
                &blob.content,
                recovery::InstallPlan {
                    trace: plan.trace,
                    expected: plan.expected_hash,
                    pending: plan.pending_mutation_id,
                    local_path: plan.local_path,
                    text: plan.text,
                    capture_id: plan.capture_id,
                    merge_source,
                },
                &self.reservation,
            ))
            .await
    }
}

impl<H: Host> Loaded<H> {
    pub(in crate::transfer::v2::pull) async fn replace(
        &self,
        host: &impl RecoveryFor<H>,
        local: bool,
    ) -> Result<bool, H::Error> {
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
            (Some(Prepared::RemoteText { source }), false) => (source, self.content.bytes(), None),
            _ => return Err(H::invalid("Missing conditional pull write")),
        };
        recovery::replace_text(host, &self.path, source, bytes, &self.transfer, intent).await
    }

    pub(in crate::transfer::v2::pull) async fn preserve(
        &self,
        host: &impl RecoveryFor<H>,
        reservation: H::Reservation,
    ) -> Result<bool, H::Error> {
        let merge = self.merge.borrow().clone();
        let Some(Prepared::KeepSource { bytes, intent }) = merge.as_deref() else {
            return Err(H::invalid("Missing preserved merge"));
        };
        recovery::preserve_merge(host, reservation, intent, bytes.clone()).await
    }

    pub(in crate::transfer::v2::pull) async fn commit_merge<R: recovery::EntryWrites<H::Error>>(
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
        writer: &impl Writer<Bytes = H::Bytes, Error = H::Error>,
    ) -> Result<bool, H::Error> {
        let payload = self.payload()?;
        let bytes = payload
            .copies
            .borrow()
            .get(path)
            .cloned()
            .ok_or_else(|| H::invalid("Missing conflict copy"))?;
        payload
            .reservation
            .pin()?
            .scope(sync_vault_io::create(
                writer,
                path,
                &bytes,
                &self.content.host.uuid()?,
            ))
            .await
    }
    pub async fn install(
        &self,
        id: &str,
        expected: &DiskExpectation,
        writer: &impl Writer<Bytes = H::Bytes, Error = H::Error>,
    ) -> Result<bool, H::Error> {
        use DiskExpectation::*;
        let payload = self.payload()?;
        let blob = payload.blob(id)?;
        let host = &self.content.host;
        let installer = ContentInstaller {
            writer,
            path: &blob.path,
            content: &blob.content,
        };
        let apply = async {
            match expected {
                Absent => installer.create(&host.uuid()?).await,
                Present(hash) => {
                    installer
                        .replace_if_unchanged(host, &payload.reservation, hash)
                        .await
                }
                Replica => installer.write_replica().await,
            }
        };
        host.run_stage(
            &blob.transfer,
            "write",
            payload.reservation.pin()?.scope(apply),
            |written| *written,
        )
        .await
    }
}

//! Fill a reserved slot from a verified download or a matching local file.
//! Only authenticated content can enter the slot or the merge cache.
use super::{Cached, Host, Loaded, Payload, Payloads, stage, working_bytes};
use crate::{
    blob::{self, Verified, plaintext_hint},
    pull::{Check, Content, Download},
    recovery::host as recovery,
};
use std::{cell::RefCell, rc::Rc};
use sync_content::memory::Reservation;
use sync_platform::Bytes;

impl<H: Host> Payloads<H> {
    pub async fn content(
        &self,
        slot: usize,
        plan: &Download<'_>,
        check: Check<'_, H::Error>,
    ) -> Result<(), H::Error> {
        let payload = self.slot(slot)?;
        if plan.content == Content::Adopt {
            return self.adopt(&payload, plan, check).await;
        }
        let state = plan.state;
        let blob_id = state
            .blob_id
            .as_deref()
            .ok_or_else(|| H::invalid("Missing pull blob"))?;
        let (transfer, verified) = self
            .download(&payload.reservation, plan, blob_id, check)
            .await?;
        let Verified {
            hash,
            bytes,
            ciphertext,
        } = verified;
        let loaded = Loaded {
            revision: recovery::DownloadRevision {
                entry_id: state.entry_id.clone(),
                revision: state.revision,
                updated_at: state.updated_at,
                blob: recovery::Blob {
                    blob_id: blob_id.into(),
                    hash,
                },
            },
            previous: plan.existing.and_then(|row| {
                Some(recovery::Blob {
                    blob_id: row.blob_id.clone()?,
                    hash: row.hash.clone()?,
                })
            }),
            path: plan.final_path.into(),
            transfer,
            bytes,
            ciphertext,
            merge: RefCell::default(),
        };
        payload
            .blobs
            .borrow_mut()
            .insert(state.entry_id.clone(), Rc::new(loaded));
        Ok(())
    }

    async fn download(
        &self,
        reservation: &H::Reservation,
        plan: &Download<'_>,
        blob_id: &str,
        check: Check<'_, H::Error>,
    ) -> Result<(H::Transfer, Verified<H::Bytes>), H::Error> {
        let state = plan.state;
        let host = &self.host;
        let transfer = host.transfer(plan.final_path, state.blob_size.map(plaintext_hint))?;
        check("pull")?;
        let encrypted = host.download(blob_id, &transfer).await?;
        check("pull")?;
        let stored = encrypted.len() as f64;
        if state.blob_size.is_some_and(|size| size != stored) {
            return Err(H::invalid(&format!(
                "Entry state {} blob size does not match metadata.",
                state.entry_id
            )));
        }
        host.observe(&transfer, plaintext_hint(stored));
        reservation.retain(working_bytes(stored))?;
        let decrypt = async {
            blob::decrypt(
                host.cipher(),
                &encrypted,
                blob_id,
                Some(plan.hash),
                H::invalid,
            )
            .await
        };
        let content = host
            .run_stage(&transfer, stage::DECRYPT, decrypt, |_| true)
            .await?;
        let mismatch = || {
            H::invalid(&format!(
                "Entry state {}@{} hash does not match metadata.",
                state.entry_id, state.revision
            ))
        };
        let (hash, bytes) = host
            .run_stage(
                &transfer,
                stage::VERIFY,
                content.verify(|bytes| host.hash(bytes), mismatch),
                |_| true,
            )
            .await?;
        if plan.cache_base {
            check("pull")?;
            host.cache(Cached {
                blob_id,
                hash: &hash,
                bytes: &encrypted,
                entry_id: &state.entry_id,
            })
            .await?;
        }
        let ciphertext = (!plan.cache_base && !host.atomic_writes()).then_some(encrypted);
        Ok((
            transfer,
            Verified {
                bytes,
                hash,
                ciphertext,
            },
        ))
    }

    /// The local file already holds the remote content. Verify it and cache
    /// it as the merge base when needed.
    async fn adopt(
        &self,
        payload: &Payload<H>,
        plan: &Download<'_>,
        check: Check<'_, H::Error>,
    ) -> Result<(), H::Error> {
        let path = plan.final_path;
        let host = &self.host;
        if !host.exists(path).await? {
            return Err(host.snapshot_changed(path));
        }
        if !plan.cache_base {
            let size = host.size(path).await?;
            if crate::local::read::hash_file(host, path, size, &payload.reservation).await?
                != plan.hash
            {
                return Err(host.snapshot_changed(path));
            }
            return Ok(());
        }
        let bytes = self.read(payload, path).await?;
        let (hash, bytes) = host.hash(bytes).await?;
        if hash != plan.hash {
            return Err(host.snapshot_changed(path));
        }
        let blob_id = plan
            .state
            .blob_id
            .as_deref()
            .ok_or_else(|| H::invalid("Missing pull blob"))?;
        let encrypted = host
            .cipher()
            .encrypt_blob(&bytes, blob_id)
            .await
            .map_err(|error| error.into_host(H::invalid))?;
        check("pull")?;
        host.cache(Cached {
            blob_id,
            hash: &hash,
            bytes: &encrypted,
            entry_id: &plan.state.entry_id,
        })
        .await
    }
}

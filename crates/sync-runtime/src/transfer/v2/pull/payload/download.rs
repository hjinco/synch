//! Fill a reserved slot from a verified download or a matching local file.
//! Only authenticated content can enter the slot or the merge cache.
use super::{Cached, Host, Loaded, Payload, Payloads};
use crate::{
    recovery::host as recovery,
    transfer::v2::pull::{Check, Content, Download},
};
use std::{cell::RefCell, rc::Rc};
use sync_content::ContentIdentity;
use sync_content::blob::{self, StoredBytes, WholeV2Sizes};
use sync_platform::Bytes;
use sync_resources::memory::Reservation;

impl<H: Host> Payloads<H> {
    pub async fn content(
        &self,
        slot: usize,
        plan: &Download<'_>,
        check: Check<'_, H::Error>,
    ) -> Result<(), H::Error> {
        let payload = self.slot(slot)?;
        let state = plan.state;
        let identity = ContentIdentity::whole_v2(state.blob_id.as_deref(), Some(plan.hash))
            .map_err(|_| H::invalid("Missing pull content identity"))?;
        if plan.content == Content::Adopt {
            return payload
                .reservation
                .pin()?
                .scope(self.adopt(&payload, plan, identity, check))
                .await;
        }
        let loaded = payload
            .reservation
            .pin()?
            .scope(self.download(&payload.reservation, plan, identity, check))
            .await?;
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
        identity: ContentIdentity<'_>,
        check: Check<'_, H::Error>,
    ) -> Result<Loaded<H>, H::Error> {
        let state = plan.state;
        let host = &self.host;
        let blob_id = identity.blob_id();
        let expected = state.stored_bytes().map_err(|e| H::invalid(&e))?;
        let hint = expected.map(|stored| WholeV2Sizes::plaintext_hint(stored).0);
        let transfer = host.transfer(plan.final_path, hint)?;
        let reader = blob::ContentReader {
            hold: reservation.pin()?,
            host,
            cipher: H::cipher,
            invalid: H::invalid,
        };
        let request = blob::ReadRequest {
            reference: identity.reference(),
            expected_hash: Some(identity.hash()),
            retain_ciphertext: std::convert::identity,
        };
        let load = async |id: &str| {
            check("pull")?;
            let available = reservation.remaining().map(WholeV2Sizes::download_limit);
            if let Some(limit) = available
                && (limit.0 == 0 || expected.is_some_and(|n| n.0 > limit.0))
            {
                return Err(H::invalid("Download exceeds remaining reservation"));
            }
            let limit = expected.or(available).map(|n| n.0);
            let encrypted = host
                .download(id, limit, reservation.pin()?, &transfer)
                .await?;
            check("pull")?;
            let stored = StoredBytes(encrypted.len() as u64);
            if expected.is_some_and(|size| size != stored) {
                return Err(H::invalid(&format!(
                    "Entry state {} blob size does not match metadata.",
                    state.entry_id
                )));
            }
            if limit.is_some_and(|n| encrypted.capacity_bytes() > n) {
                return Err(H::invalid("Download buffer exceeds its bound"));
            }
            host.observe(&transfer, WholeV2Sizes::plaintext_hint(stored).0);
            let spare = encrypted.capacity_bytes().saturating_sub(stored.0);
            reservation.retain(WholeV2Sizes::download_working_bytes(stored).0 + spare as f64)?;
            Ok(encrypted)
        };
        let mismatch = || {
            H::invalid(&format!(
                "Entry state {}@{} hash does not match metadata.",
                state.entry_id, state.revision
            ))
        };
        let blob::VerifiedRead {
            hash,
            content,
            ciphertext: encrypted,
        } = reader
            .read_with_stages(request, load, mismatch, host, &transfer)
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
        Ok(Loaded {
            revision: recovery::DownloadRevision {
                entry_id: state.entry_id.clone(),
                revision: state.revision,
                updated_at: state.updated_at,
                blob: recovery::Blob {
                    blob_id: identity.blob_id().into(),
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
            content,
            ciphertext,
            merge: RefCell::default(),
        })
    }

    /// The local file already holds the remote content. Verify it and cache
    /// it as the merge base when needed.
    async fn adopt(
        &self,
        payload: &Payload<H>,
        plan: &Download<'_>,
        identity: ContentIdentity<'_>,
        check: Check<'_, H::Error>,
    ) -> Result<(), H::Error> {
        let path = plan.final_path;
        let host = &self.host;
        if !host.exists(path).await? {
            return Err(host.snapshot_changed(path));
        }
        if !plan.cache_base {
            if host.hash_file(path, &payload.reservation).await? != identity.hash() {
                return Err(host.snapshot_changed(path));
            }
            return Ok(());
        }
        let bytes = self.read(payload, path).await?;
        let (hash, bytes) = host.hash_held(bytes, payload.reservation.pin()?).await?;
        if hash != identity.hash() {
            return Err(host.snapshot_changed(path));
        }
        let blob_id = identity.blob_id();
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

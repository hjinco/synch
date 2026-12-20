//! Prepare a three-way merge and seal the data needed for crash recovery.
//! Installation owns the first journal or vault write.
use super::{Host, Payload, Payloads, Prepared};
use crate::{
    conflict::merge_for_text_writer,
    mutation::ContentPlan,
    pull::{Base, Merge, Metadata, Pending},
    recovery::host::{DownloadRevision, MergeIntent, MergeMutation, Staged},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::rc::Rc;
use sync_platform::Bytes;
use sync_resources::memory::Reservation;
use sync_vault_io::merge_working_bytes;

impl<H: Host> Payloads<H> {
    /// Three-way merges a pending text edit with the downloaded remote text.
    /// `None` leaves the conflict to the configured policy.
    pub async fn merge(
        &self,
        slot: usize,
        id: &str,
        dirty: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, H::Error> {
        let payload = self.slot(slot)?;
        let blob = payload.blob(id)?;
        let path = blob.path.as_str();
        let Some(strategy) = merge_for_text_writer(path) else {
            return Ok(None);
        };
        let remote_hash = blob.revision.blob.hash.as_str();
        let remote = blob.content.bytes();
        let (Some(base_blob), Some(base_hash)) = (&base.blob_id, &base.hash) else {
            return Err(H::invalid("Incomplete pull merge plan"));
        };
        let host = &self.host;
        let Some((Some(cached_hash), cached)) = payload
            .reservation
            .pin()?
            .scope(host.cached(base_blob))
            .await?
        else {
            return Ok(None);
        };
        if &cached_hash != base_hash || !host.exists(path).await? {
            return Ok(None);
        }
        payload
            .reservation
            .retain(merge_working_bytes(cached.len() as f64).0)?;
        let base_bytes = payload
            .reservation
            .pin()?
            .scope(host.cipher().decrypt_blob(&cached, base_blob))
            .await
            .map_err(|error| error.into_host(H::invalid))?;
        let (verified, base_bytes) = host
            .hash_held(base_bytes, payload.reservation.pin()?)
            .await?;
        if &verified != base_hash {
            return Err(H::invalid("Cached edit base digest mismatch"));
        }
        let (source_hash, local) = host
            .verified_read(path, host.size(path).await?, &payload.reservation)
            .await?;
        if host.bulk_window().is_some() {
            payload.reservation.retain(
                strategy.scratch_bytes(
                    local.len() as u64 + remote.len() as u64 + base_bytes.len() as u64,
                ) as f64,
            )?;
        }
        let local_text = local.to_vec();
        let Ok(merged) = strategy.merge(&base_bytes.to_vec(), &local_text, &remote.to_vec()) else {
            return Ok(None);
        };
        if std::str::from_utf8(&local_text).is_err() {
            return Err(H::invalid("Invalid UTF-8 in clean merge source"));
        }
        let (merged_hash, merged) = host
            .hash_held(H::Bytes::from_vec(merged), payload.reservation.pin()?)
            .await?;
        let keep_source = !host.comparable(&local, path)?;
        let prepared = if merged_hash == remote_hash && !keep_source {
            Prepared::RemoteText { source: local }
        } else {
            let intent = self
                .intent(
                    &payload,
                    Intent {
                        dirty,
                        path,
                        revision: &blob.revision,
                        keep_source,
                        local: &local,
                        merged: &merged,
                        merged_hash: &merged_hash,
                        source_hash: &source_hash,
                    },
                )
                .await?;
            if keep_source {
                Prepared::KeepSource {
                    bytes: merged,
                    intent,
                }
            } else {
                Prepared::Local {
                    source: local,
                    bytes: merged,
                    intent,
                }
            }
        };
        let kind = match prepared {
            Prepared::Local { .. } => Merge::Local,
            Prepared::RemoteText { .. } => Merge::RemoteText,
            Prepared::KeepSource { .. } => Merge::KeepSource,
        };
        blob.merge.replace(Some(Rc::new(prepared)));
        Ok(Some(kind))
    }

    /// The durable record that lets recovery finish a merge after a crash.
    async fn intent(
        &self,
        payload: &Payload<H>,
        input: Intent<'_, H::Bytes>,
    ) -> Result<Box<MergeIntent>, H::Error> {
        let host = &self.host;
        let cipher = host.cipher();
        let revision = input.revision.revision;
        let plan = ContentPlan::fresh(input.merged_hash, || host.uuid())?;
        let source_blob_id = host.uuid()?;
        let (local, merged) = (input.local, input.merged);
        payload
            .reservation
            .retain((local.len() + merged.len()) as f64 * 4.0)?;
        let seal = async |bytes: &H::Bytes, id: &str| {
            payload
                .reservation
                .pin()?
                .scope(cipher.encrypt_blob(bytes, id))
                .await
                .map(|sealed| STANDARD.encode(sealed.to_vec()))
                .map_err(|error| error.into_host(H::invalid))
        };
        let staged = Staged {
            source_ciphertext: seal(local, &source_blob_id).await?,
            merged_ciphertext: seal(merged, plan.blob_id()).await?,
            source_blob_id,
        };
        let sealed = plan
            .seal_with(
                &input.dirty.entry_id,
                revision,
                H::invalid,
                async |hash, context| {
                    let metadata = Metadata {
                        path: input.path.into(),
                        hash: Some(hash.into()),
                    };
                    cipher
                        .encrypt_metadata(&metadata, &context)
                        .await
                        .map_err(|error| error.into_host(H::invalid))
                },
            )
            .await?;
        Ok(Box::new(MergeIntent {
            entry_id: input.dirty.entry_id.clone(),
            path: input.path.into(),
            keep_source: Some(input.keep_source),
            installed: None,
            source_mutation_id: input.dirty.mutation_id.clone(),
            staged: Some(staged),
            source_hash: input.source_hash.into(),
            remote_updated_at: input.revision.updated_at,
            mutation: MergeMutation {
                entry_id: input.dirty.entry_id.clone(),
                mutation_id: host.uuid()?,
                base_revision: revision,
                base_blob_id: input.revision.blob.blob_id.clone(),
                base_hash: input.revision.blob.hash.clone(),
                blob_id: sealed.blob_id,
                hash: sealed.hash.into(),
                created_at: host.now(),
                encrypted_metadata: sealed.encrypted_metadata,
                // Preserve the operation field in the persisted journal.
                extra: [("op".into(), Value::from("upsert"))].into_iter().collect(),
            },
            extra: Default::default(),
        }))
    }
}

struct Intent<'a, B> {
    dirty: &'a Pending,
    path: &'a str,
    revision: &'a DownloadRevision,
    keep_source: bool,
    local: &'a B,
    merged: &'a B,
    merged_hash: &'a str,
    source_hash: &'a str,
}

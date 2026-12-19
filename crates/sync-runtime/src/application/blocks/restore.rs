//! Restore one retained root without opening a transfer. A dispatched restore
//! belongs to the original edit base and is never an ordinary queued upload.
use super::*;
use crate::{
    history::{Entry, Version},
    realtime::V3Proof,
    store::Record,
};
use download::{Payload, RevisionMetadata};
use serde::{Deserialize, Serialize};
use sync_content::v3::SealedRevision;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Intent {
    mutation: Id,
    version: Id,
    source: u64,
    base: u64,
    op: Operation,
    content_ref: Option<ContentRef<Id>>,
    wire: String,
    created_at: f64,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    async fn restore_metadata(
        &self,
        id: Id,
        path: &str,
        version: &Version,
    ) -> Result<Metadata, H::Error> {
        let source = Revision {
            entry_id: id,
            revision: version.source_revision,
            op: version.op,
            content_ref: version.content_ref,
        };
        let invalid = || H::invalid("Invalid restore source");
        let wire = &version.encrypted_metadata;
        let mut meta = match (source.op, source.content_ref) {
            (Operation::Upsert, Some(ContentRef::WholeV2(root))) => {
                // Preserve unknown legacy lengths and digests. The catalog
                // size is not authenticated content metadata.
                let meta = self
                    .whole_metadata(id, source.revision, root, wire)
                    .await?
                    .ok_or_else(invalid)?;
                if let Some(size) = version.root_cipher_bytes {
                    let object = http::Whole::new(id, source.revision, root, size, meta.sha256)
                        .map_err(H::invalid)?;
                    if meta.length.is_some_and(|n| n != object.length()) {
                        return Err(invalid());
                    }
                }
                meta
            }
            (Operation::Upsert, Some(_)) => {
                let remote = version.retained(id).map_err(H::invalid)?;
                let target = self.authenticate(&remote).await?;
                let file = match target.payload {
                    Payload::Direct(block) => block.file(),
                    Payload::Manifest(file) => file,
                    Payload::Whole(_) => return Err(invalid()),
                };
                Metadata {
                    path: target.path,
                    content_key_version: Some(self.version),
                    length: Some(file.length),
                    sha256: Some(file.sha256),
                }
            }
            (Operation::Delete, None) => match self.revision_metadata(source, wire).await? {
                RevisionMetadata::Opened(meta) => meta,
                RevisionMetadata::Legacy => Metadata {
                    path: self
                        .legacy_deletion(
                            &id.to_string(),
                            source.revision,
                            version.blob_id.as_deref(),
                            wire,
                        )
                        .await?,
                    length: None,
                    sha256: None,
                    content_key_version: None,
                },
                RevisionMetadata::Deferred => return Err(invalid()),
            },
            _ => return Err(invalid()),
        };
        if meta
            .content_key_version
            .is_some_and(|key| key != self.version)
        {
            return Err(H::invalid("Restore content key is unavailable"));
        }
        if source.op == Operation::Delete {
            // A historical tombstone must only remove this entry's current name.
            meta.path = path.into();
        }
        Ok(meta)
    }

    async fn restore_request(
        &self,
        record: &Record,
        id: Id,
        version: &Version,
        meta: &Metadata,
    ) -> Result<(Intent, SealedRevision), H::Error> {
        let version_id = version.version_id.parse().map_err(H::invalid)?;
        let target = Revision {
            entry_id: id,
            revision: record.base_revision + 1,
            op: version.op,
            content_ref: version.content_ref,
        };
        let cipher = self.host.cipher().v3(self.vault, self.version);
        if let Some(saved) = record.extra.get(Record::RESTORE_INTENT) {
            let ambiguous =
                || H::invalid("Sync the previous restore before restoring another version.");
            let intent: Intent = serde_json::from_str(saved.as_str().ok_or_else(ambiguous)?)
                .map_err(|_| ambiguous())?;
            if intent.base != record.base_revision {
                return Err(ambiguous());
            }
            if intent.version == version_id && self.receipt_valid(intent.created_at) {
                // A receipt can outlive the history listing. Only replay the
                // exact sealed request, even if retention has since run.
                if intent.source != version.source_revision
                    || intent.op != version.op
                    || intent.content_ref != version.content_ref
                {
                    return Err(ambiguous());
                }
                let (sealed, opened) = self
                    .crypto(cipher.reopen_for_commit(target, &intent.wire))
                    .await?;
                if opened != *meta {
                    return Err(ambiguous());
                }
                return Ok((intent, sealed));
            }

            // An explicit new selection can replace an unresolved request
            // only while its original base is still the server's live head.
            let request = crate::pull::Request {
                since_cursor: 0,
                target_cursor: None,
                after: None,
                limit: 1,
                entry_ids: Some(vec![record.entry_id.clone()]),
            };
            let current = self
                .host
                .list(&request)
                .await?
                .single_live(&request)
                .map_err(H::invalid)?;
            if current.revision != intent.base
                || !record
                    .state()
                    .base
                    .matches_live_source(&self.authenticate(&current).await?.row)
            {
                return Err(ambiguous());
            }
        }
        let found = self
            .find_version(
                id,
                |v| v.version_id == version.version_id,
                || self.check_generation(),
            )
            .await?;
        if found.as_ref() != Some(version) {
            return Err(H::invalid(
                "This version is no longer available for this file.",
            ));
        }
        let sealed = self.crypto(cipher.seal_for_commit(target, meta)).await?;
        let intent = Intent {
            mutation: self.host.uuid()?,
            version: version_id,
            source: version.source_revision,
            base: record.base_revision,
            op: version.op,
            content_ref: version.content_ref,
            wire: sealed.wire().into(),
            created_at: self.host.now(),
        };
        Ok((intent, sealed))
    }

    pub(super) async fn restore(
        &self,
        path: &str,
        entry: &Entry,
        version: &Version,
    ) -> Result<(), H::Error> {
        let id = entry.entry_id.parse().map_err(H::invalid)?;
        if !(1..=entry.revision).contains(&version.source_revision)
            || !crate::is_safe_size(version.captured_at)
            || entry.revision >= crate::MAX_SAFE_INTEGER
        {
            return Err(H::invalid("Invalid restore revision"));
        }
        self.admit(path, true).await?;
        let meta = self.restore_metadata(id, path, version).await?;
        self.admit(&meta.path, true).await?;
        let names = [path, meta.path.as_str()];
        let resources = Resources {
            entries: vec![entry.entry_id.clone()],
            paths: if path == meta.path {
                vec![path.into()]
            } else {
                vec![path.into(), meta.path.clone()]
            },
        };
        let changed = || H::invalid("Sync local changes before restoring version history.");
        let record = store::by_id(self.tables, &entry.entry_id)
            .await
            .map_err(Into::into)?
            .ok_or_else(changed)?;
        let state = record.state();
        if !record.local_known
            || record.dirty
            || record.has_pending()
            || record.base_revision != entry.revision
            || record.base_path.as_deref() != Some(path)
            || record.local_path != record.base_path
            || record.local_deleted
            || record.local_hash != record.base_hash
            || !state
                .remote
                .as_ref()
                .is_some_and(|remote| state.base.matches_live_source(remote))
        {
            return Err(changed());
        }
        let hash = record.base_hash.as_deref().ok_or_else(changed)?;
        let (intent, sealed) = self.restore_request(&record, id, version, &meta).await?;
        let mutation = V3Mutation::new(intent.mutation, &sealed, V3Proof::Restore(intent.version))
            .map_err(H::invalid)?;
        let size = self
            .host
            .verification_size(path)
            .await?
            .ok_or_else(changed)?;
        let cost = self.verification_cost(path, size).ok_or_else(changed)?;
        let mut attempt = self
            .reserved(
                path,
                cost.bytes,
                upload_purpose(path),
                stages::OperationKind::Metadata { upload: true },
            )
            .await?;
        attempt.host.limit_verification(cost.verification_limit);
        let saved =
            serde_json::to_string(&intent).map_err(|_| H::invalid("Invalid restore request"))?;
        let mut journal = record.clone();
        journal
            .extra
            .insert(Record::RESTORE_INTENT.into(), saved.clone().into());
        {
            let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
            attempt.admit(path, true).await?;
            attempt.admit(&meta.path, true).await?;
            if !attempt.still_owned(&state, &names).await?
                || path != meta.path && attempt.host.writer().exists(&meta.path).await?
                || !attempt.host.fits_verification(path).await?
                || attempt
                    .stage(ResourceStage::ReadAndHash, attempt.host.local_hash(path))
                    .await?
                    != hash
            {
                return Err(changed());
            }
            attempt.check_generation()?;
            if !store::run(
                self.tables,
                Op::RestoreIntent {
                    observed: Box::new(record),
                    request: Some(saved),
                },
            )
            .await
            .map_err(Into::into)?
            {
                return Err(changed());
            }
        }
        attempt.admit(path, true).await?;
        attempt.admit(&meta.path, true).await?;
        if !attempt.receipt_valid(intent.created_at) {
            return Err(H::invalid("Restore request expired. Sync before retrying."));
        }
        let batch = attempt.host.commit(mutation).await?;
        attempt.check_generation()?;
        let [reply] = batch
            .results
            .try_into()
            .map_err(|_| H::invalid("Invalid restore result count"))?;
        match reply
            .restore(
                &entry.entry_id,
                &intent.mutation.to_string(),
                entry.revision,
                &version.version_id,
                version.source_revision,
            )
            .map_err(H::invalid)?
        {
            Ok(_) => Ok(()), // Only pull advances the local base and clears the intent.
            Err(error) => {
                store::run(
                    self.tables,
                    Op::RestoreIntent {
                        observed: Box::new(journal),
                        request: None,
                    },
                )
                .await
                .map_err(Into::into)?;
                Err(self.host.rejected(error))
            }
        }
    }
}

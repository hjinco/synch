//! Restore one retained root without opening a transfer. A dispatched restore
//! belongs to the original edit base and is never an ordinary queued upload.
mod deleted;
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

    // The envelope selects the metadata key. The authenticated payload
    // can reference content under a different key, even on receipt replay.
    async fn reopen_restore(
        &self,
        revision: Revision,
        wire: &str,
    ) -> Result<(SealedRevision, Metadata), H::Error> {
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let (sealed, meta) = self
            .crypto(cipher.reopen_for_commit(revision, wire))
            .await?;
        if meta.content_key_version != revision.content_ref.map(|_| self.version) {
            return Err(H::invalid("Restore content key is unavailable"));
        }
        Ok((sealed, meta))
    }

    async fn restore_request(
        &self,
        record: &Record,
        id: Id,
        version: &Version,
        legacy_selection: bool,
        meta: &Metadata,
    ) -> Result<(Intent, SealedRevision), H::Error> {
        let version_id = version.version_id.parse().map_err(H::invalid)?;
        let target = Revision {
            entry_id: id,
            revision: record.base_revision + 1,
            op: version.op,
            content_ref: version.content_ref,
        };
        let saved = Self::saved_restore(record)?;
        let verify_base = saved.is_some() || legacy_selection || record.base_v3.is_none();
        if let Some(intent) = saved {
            let ambiguous =
                || H::invalid("Sync the previous restore before restoring another version.");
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
                let (sealed, opened) = self.reopen_restore(target, &intent.wire).await?;
                if opened != *meta {
                    return Err(ambiguous());
                }
                return Ok((intent, sealed));
            }
        }
        // A selection from a v2 listing and an expired request both need
        // the original live head. Never rebase a restore onto a later save.
        if verify_base {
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
            if current.revision != record.base_revision
                || !queue::same_revision(&record.base(), &self.authenticate(&current).await?.row)
                    .map_err(H::invalid)?
            {
                return Err(H::invalid(
                    "Sync the current file before restoring this version.",
                ));
            }
        }
        let mut found = self
            .find_version(
                id,
                |v| v.version_id == version.version_id,
                || self.check_generation(),
            )
            .await?;
        if legacy_selection && let Some(current) = &mut found {
            // V2 listings lack the catalog length. Require the exact same
            // source, including the whole root and original envelope.
            if let (Some(size), Some(ContentRef::WholeV2(root))) =
                (current.root_cipher_bytes.take(), current.content_ref)
            {
                http::Whole::new(id, current.source_revision, root, size, meta.sha256)
                    .map_err(H::invalid)?;
            }
        }
        if found.as_ref() != Some(version) {
            return Err(H::invalid(
                "This version is no longer available for this file.",
            ));
        }
        self.seal_restore(target, version_id, version.source_revision, meta)
            .await
    }

    async fn seal_restore(
        &self,
        target: Revision,
        version: Id,
        source: u64,
        meta: &Metadata,
    ) -> Result<(Intent, SealedRevision), H::Error> {
        let cipher = self.host.cipher().v3(self.vault, self.version);
        let sealed = self.crypto(cipher.seal_for_commit(target, meta)).await?;
        let intent = Intent {
            mutation: self.host.uuid()?,
            version,
            source,
            base: target.revision - 1,
            op: target.op,
            content_ref: target.content_ref,
            wire: sealed.wire().into(),
            created_at: self.host.now(),
        };
        Ok((intent, sealed))
    }

    fn saved_restore(record: &Record) -> Result<Option<Intent>, H::Error> {
        let invalid = || H::invalid("Invalid saved restore request");
        record
            .extra
            .get(Record::RESTORE_INTENT)
            .map(|saved| {
                serde_json::from_str(saved.as_str().ok_or_else(invalid)?).map_err(|_| invalid())
            })
            .transpose()
    }

    async fn journal_restore(
        &self,
        mut record: Record,
        intent: &Intent,
    ) -> Result<Record, H::Error> {
        self.check_generation()?;
        let saved =
            serde_json::to_string(intent).map_err(|_| H::invalid("Invalid restore request"))?;
        let op = Op::RestoreIntent {
            observed: Box::new(record.clone()),
            request: Some(saved.clone()),
        };
        if !store::run(self.tables, op).await.map_err(Into::into)? {
            return Err(H::invalid("Local file changed before restore"));
        }
        record
            .extra
            .insert(Record::RESTORE_INTENT.into(), saved.into());
        Ok(record)
    }

    async fn confirm_restore(
        &self,
        journal: Record,
        intent: &Intent,
        reply: crate::push::commit::Reply,
    ) -> Result<(), H::Error> {
        self.check_generation()?;
        match reply
            .restore(
                &journal.entry_id,
                &intent.mutation.to_string(),
                intent.base,
                &intent.version.to_string(),
                intent.source,
            )
            .map_err(H::invalid)?
        {
            Ok(_) => Ok(()), // Pull advances the base and clears the intent.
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
        // An explicit selection may predate the socket upgrade. V2 never
        // journaled restore requests, so no ordinary edit implies a restore.
        let legacy_selection = version.op == Operation::Upsert && version.content_ref.is_none();
        let mut converted;
        let version = if legacy_selection {
            let root = version
                .blob_id
                .as_deref()
                .filter(|_| version.root_cipher_bytes.is_none())
                .ok_or_else(|| H::invalid("Invalid v2 restore selection"))?
                .parse()
                .map_err(H::invalid)?;
            converted = version.clone();
            converted.content_ref = Some(ContentRef::WholeV2(root));
            &converted
        } else {
            version
        };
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
        if !state.keys_available(self.version) {
            return Err(H::invalid("Current file key is unavailable"));
        }
        if self.coordinator.recovery_pending(&entry.entry_id)
            || !record.local_known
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
        let (intent, sealed) = self
            .restore_request(&record, id, version, legacy_selection, &meta)
            .await?;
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
        let journal = {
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
            self.journal_restore(record, &intent).await?
        };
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
        self.confirm_restore(journal, &intent, reply).await
    }
}

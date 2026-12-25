//! Reject ambiguous v3 state before a host publishes it. Old rows can
//! still be incomplete and are read under the legacy rules.
use super::UploadPhase;
use super::{Invalid, Mutation, Reconcile, Record, RevisionInfo, StateInput, StateRow};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sync_content::Operation;
use sync_content::v3::{EncryptedRevision, Id, KeyVersion};
use sync_platform::MAX_SAFE_INTEGER;

impl StateRow {
    // The installed source is not the base path during a chained rotation.
    // Bind it to the same entry, vault, local bytes and exact incoming
    // revision. An ordinary unsent rename must never imply a disk capture.
    pub(super) fn chained_move_binding(&self, vault: Id) -> Option<serde_json::Value> {
        let local = self.local.as_ref()?;
        let remote = self.remote.as_ref()?;
        if self.base.revision == 0
            || self.base.deleted
            || self.base.v3.is_none()
            || remote.deleted
            || remote.v3.is_none()
            || remote.revision <= self.base.revision
            || local.live_path()? == remote.path.as_deref()?
            || local.live_path()? == self.base.path.as_deref()?
            || local.hash.is_none()
            || local.v3.is_none()
        {
            return None;
        }
        let snapshot = serde_json::to_vec(&(
            vault,
            &self.entry_id,
            &self.base,
            remote,
            &local.path,
            &local.hash,
            &local.v3,
            &self.dirty,
        ))
        .ok()?;
        Some(
            STANDARD
                .encode(sync_content::v3::FileDigest::of(&snapshot).sha256)
                .into(),
        )
    }

    pub fn has_chained_move(&self) -> bool {
        self.chained_move.is_some()
    }

    pub fn resuming_move(&self, vault: Id) -> bool {
        self.chained_move
            .as_deref()
            .is_some_and(|marker| self.chained_move_binding(vault).as_ref() == Some(marker))
    }

    /// Bind only stable source and revision fields. A host may refresh its
    /// stat cache independently of the upload. The sealed revision is still
    /// authenticated separately before any replay.
    pub(super) fn upload_binding(
        &self,
        vault: Id,
        phase: UploadPhase,
    ) -> Option<serde_json::Value> {
        let p = self.dirty.as_ref()?;
        let local = self.local.as_ref()?;
        if p.queued_block != (phase == UploadPhase::Planning) {
            return None;
        }
        let partition = sync_content::v3::PARTITION_VERSION;
        // A concurrent pull can journal a newer remote head while this
        // draft still names the old base. Only a push requires them to match.
        let snapshot = serde_json::to_vec(&(
            vault,
            partition,
            phase,
            &self.base,
            &local.path,
            &local.hash,
            &local.v3,
            local.deleted,
            p,
        ))
        .ok()?;
        Some(serde_json::json!({
            "phase": phase, "partition": partition, "operation": p.mutation_id,
            "snapshot": STANDARD.encode(sync_content::v3::FileDigest::of(&snapshot).sha256),
        }))
    }

    // The preimage remains the queued edit until the conditional write is
    // verified. Only the exact remote head and edit can use this output.
    pub(super) fn merge_binding(
        &self,
        hash: &str,
        length: u64,
        different_prefix: bool,
    ) -> Option<serde_json::Value> {
        let p = self.dirty.as_ref()?;
        let local = self.local.as_ref()?;
        let remote = self.remote.as_ref()?;
        if !p.queued_block
            || p.upload_attempt.is_some()
            || p.blocked.is_some()
            || !p.matches_v3_edit(local, &self.base)
            || self.base.v3.is_none()
            || self.base.deleted
            || remote.deleted
            || remote.revision <= self.base.revision
            || remote.v3.is_none()
            || remote.hash.is_none()
            || local.hash.is_none()
            || local.live_path()? == self.base.path.as_deref()?
            || remote.path == self.base.path
        {
            return None;
        }
        let binding = (
            &self.entry_id,
            &self.base,
            remote,
            &local.path,
            p,
            hash,
            length,
        );
        // Older receipts only bind the whole output. They cannot prove
        // that a short save differs from a partially written merge.
        let snapshot = if different_prefix {
            serde_json::to_vec(&(binding, "differentPrefix"))
        } else {
            serde_json::to_vec(&binding)
        }
        .ok()?;
        let mut marker = serde_json::json!({
            "hash": hash, "length": length,
            "snapshot": STANDARD.encode(sync_content::v3::FileDigest::of(&snapshot).sha256),
        });
        if different_prefix {
            marker["differentPrefix"] = true.into();
        }
        Some(marker)
    }

    pub fn merge_output(&self) -> Option<(&str, u64, bool)> {
        let marker = self.dirty.as_ref()?.merge_output.as_ref()?;
        let hash = marker["hash"].as_str()?;
        let length = marker["length"].as_u64()?;
        let different_prefix = marker.get("differentPrefix").is_some();
        (self.merge_binding(hash, length, different_prefix)? == *marker).then_some((
            hash,
            length,
            different_prefix,
        ))
    }

    // The operation remains the same even if the remote file at the
    // occupied name changes again. The slot selects a name derived
    // from the moved entry, never an arbitrary path from the receipt.
    pub(super) fn displacement_binding(
        &self,
        vault: Id,
        owner: Id,
        slot: u32,
    ) -> Option<serde_json::Value> {
        let p = self.dirty.as_ref()?;
        let local = self.local.as_ref()?;
        let source = local.live_path()?;
        let valid_source = if self.base.revision == 0 {
            // An unsent create has no original name to restore.
            slot > 0
                && self.remote.is_none()
                && self.base.path.is_none()
                && self.base.v3.is_none()
                && self.base.hash.is_none()
                && self.base.blob_id.is_none()
                && p.base_blob_id.is_none()
        } else {
            self.remote_matches_live_v3_base() && source != self.base.path.as_deref()?
        };
        if !p.queued_block
            || p.upload_attempt.is_some()
            || p.merge_output.is_some()
            || p.blocked.is_some()
            || !p.matches_v3_edit(local, &self.base)
            || !valid_source
            || self.entry_id == owner.to_string()
        {
            return None;
        }
        let snapshot = serde_json::to_vec(&(
            vault,
            owner,
            slot,
            &self.entry_id,
            &self.base,
            &local.path,
            &local.hash,
            &local.v3,
            p,
        ))
        .ok()?;
        Some(serde_json::json!({
            "slot": slot,
            "snapshot": STANDARD.encode(sync_content::v3::FileDigest::of(&snapshot).sha256),
        }))
    }

    pub fn displacement(&self, vault: Id, owner: Id) -> Option<u32> {
        let marker = self.dirty.as_ref()?.displacement.as_deref()?;
        let slot = marker["slot"].as_u64()?.try_into().ok()?;
        (self.displacement_binding(vault, owner, slot)? == *marker).then_some(slot)
    }

    pub fn matches_upload(&self, vault: Id) -> bool {
        let Some(p) = self.dirty.as_ref().filter(|p| p.upload_attempt.is_some()) else {
            return true;
        };
        p.upload_phase()
            .is_some_and(|phase| self.upload_binding(vault, phase) == p.upload_attempt)
    }

    /// Check each referenced key before replacing or replaying an edit.
    /// Valid records from newer clients remain readable in the store.
    pub fn keys_available(&self, key: KeyVersion) -> bool {
        let dirty = self.dirty.as_ref();
        [
            self.base.v3.as_deref(),
            self.remote.as_ref().and_then(|r| r.v3.as_deref()),
            self.local.as_ref().and_then(|r| r.v3.as_deref()),
            dirty.and_then(|p| p.v3.as_deref()),
            dirty.and_then(|p| p.base_v3.as_deref()),
        ]
        .into_iter()
        .flatten()
        .all(|info| info.uses_key(key))
    }

    /// Only a fully installed base or an unsent draft can accept an edit.
    /// Never discard an ambiguous transfer or interrupted installation.
    pub fn editable_v3(&self, key: KeyVersion) -> bool {
        self.editable(key, false)
    }

    /// Preview the same row after PendingRow::reopen, without copying its
    /// encrypted data. The caller still needs a definitive outcome before
    /// actually clearing a dispatch or replacing any part of the record.
    pub fn editable_after_reopen(&self, key: KeyVersion) -> bool {
        self.dirty.is_some() && self.editable(key, true)
    }

    fn editable(&self, key: KeyVersion, reopened: bool) -> bool {
        if !self.keys_available(key) {
            return false;
        }
        let Some(local) = &self.local else {
            return false;
        };
        if let Some(p) = &self.dirty {
            if p.displacing()
                || !reopened
                    && (!p.queued_block
                        || p.upload_attempt
                            .as_ref()
                            .is_some_and(|a| a["partition"] != sync_content::v3::PARTITION_VERSION))
                || p.blocked.is_some()
                || !p.matches_v3_edit(local, &self.base)
            {
                return false;
            }
            // A fresh conflict copy has no remote identity to preserve yet.
            if self.base.revision == 0 {
                return !local.deleted
                    && self.remote.is_none()
                    && self.base.v3.is_none()
                    && self.base.hash.is_none()
                    && self.base.blob_id.is_none()
                    && p.base_blob_id.is_none();
            }
        }
        self.remote_matches_live_v3_base()
            && (self.dirty.is_some()
                // A canceled deletion can be edited again when the file is recreated.
                || local.deleted && local.path.is_none() && local.v3.as_ref().is_some_and(|v| v.content_ref.is_none())
                || !local.deleted
                    && local.path == self.base.path
                    && local.v3 == self.base.v3
                    && local.hash == self.base.hash)
    }

    pub fn has_v3(&self) -> bool {
        self.base.v3.is_some()
            || self.remote.as_ref().is_some_and(|r| r.v3.is_some())
            || self.local.as_ref().is_some_and(|r| r.v3.is_some())
            || self
                .dirty
                .as_ref()
                .is_some_and(|r| r.v3.is_some() || r.base_v3.is_some())
    }
}

impl Record {
    pub fn has_v3(&self) -> bool {
        self.remote_v3.is_some()
            || self.local_v3.is_some()
            || self.base_v3.is_some()
            || self.pending_v3.is_some()
            || self.pending_base_v3.is_some()
    }

    /// Old rows may be partial. Validate the new fields only where a v3
    /// revision is present. Authentication still happens at the crypto boundary.
    pub fn validate_v3(&self) -> Result<(), Invalid> {
        if !self.has_v3() {
            return Ok(());
        }
        let invalid = |message: &'static str| Invalid(message.into());
        self.entry_id.parse::<Id>().map_err(invalid)?;
        let check = |info: &RevisionInfo, id: &Option<String>, hash: &Option<String>, deleted| {
            info.validate(id.as_deref(), hash.as_deref(), deleted)
                .map_err(invalid)
        };
        if let Some(info) = &self.remote_v3 {
            if !self.remote_known || !(1..=MAX_SAFE_INTEGER).contains(&self.remote_revision) {
                return Err(invalid("Invalid v3 remote revision"));
            }
            check(
                info,
                &self.remote_blob_id,
                &self.remote_hash,
                self.remote_deleted,
            )?;
        }
        if let Some(info) = &self.local_v3 {
            if !self.local_known {
                return Err(invalid("Missing v3 local revision"));
            }
            check(
                info,
                &self.local_blob_id,
                &self.local_hash,
                self.local_deleted,
            )?;
        }
        if let Some(info) = &self.base_v3 {
            if !(1..=MAX_SAFE_INTEGER).contains(&self.base_revision) {
                return Err(invalid("Invalid v3 base revision"));
            }
            check(info, &self.base_blob_id, &self.base_hash, self.base_deleted)?;
        }
        if let Some(info) = &self.pending_base_v3 {
            if self.pending_v3.is_none() || self.pending_base_revision.is_none_or(|n| n == 0) {
                return Err(invalid("Missing pending v3 revision"));
            }
            check(
                info,
                &self.pending_base_blob_id,
                &self.pending_base_hash,
                info.content_ref.is_none(),
            )?;
        }
        if let Some(info) = &self.pending_v3 {
            if !self.has_pending()
                || self
                    .pending_base_revision
                    .is_none_or(|n| n >= MAX_SAFE_INTEGER)
            {
                return Err(invalid("Incomplete v3 mutation"));
            }
            self.pending_mutation_id
                .as_deref()
                .unwrap_or_default()
                .parse::<Id>()
                .map_err(invalid)?;
            check(
                info,
                &self.pending_blob_id,
                &self.pending_hash,
                self.pending_op == Some(Operation::Delete),
            )?;
            let envelope = EncryptedRevision::parse(
                self.pending_encrypted_metadata
                    .as_deref()
                    .unwrap_or_default(),
            )
            .map_err(invalid)?;
            if envelope.key_version() != info.metadata_key_version {
                return Err(invalid("Mismatched pending metadata key version"));
            }
        }
        Ok(())
    }

    /// A rollback can restore an exact pre-upgrade snapshot. Ordinary
    /// updates must not replace an existing v3 side with legacy fields.
    pub(super) fn validate_replacement(&self, old: &Self) -> Result<(), Invalid> {
        let downgrades = (old.remote_v3.is_some() && self.remote_known && self.remote_v3.is_none())
            || (old.local_v3.is_some() && self.local_known && self.local_v3.is_none())
            || (old.pending_v3.is_some() && self.dirty && self.pending_v3.is_none())
            || (old.base_v3.is_some() && self.base_revision > 0 && self.base_v3.is_none());
        if downgrades {
            return Err(Invalid(
                "Cannot replace a v3 revision with a legacy write".into(),
            ));
        }
        Ok(())
    }
}

// A host can supply nested rows. Check their original owner before
// flattening them into a record under the outer entry ID.
fn check_owner(entry: &str, nested: &str, v3: bool) -> Result<(), Invalid> {
    if v3 && entry != nested {
        return Err(Invalid("Wrong entry for v3 revision".into()));
    }
    Ok(())
}

fn check_mutation(entry: &str, mutation: &Mutation) -> Result<(), Invalid> {
    check_owner(
        entry,
        &mutation.entry_id,
        mutation.v3.is_some() || mutation.base_v3.is_some(),
    )
}

impl Mutation {
    /// Resolve a v3 edit against its original revision, never against a
    /// newer path or a different root that happens to have the same hash.
    pub(super) fn validate_target(&self, old: Option<&Record>) -> Result<(), Invalid> {
        if self.v3.is_none() {
            if self.base_v3.is_some() || old.is_some_and(Record::has_v3) {
                return Err(Invalid(
                    "Cannot queue a legacy mutation over v3 state".into(),
                ));
            }
            return Ok(());
        }
        let stale = || Invalid("Stale v3 mutation base".into());
        if self.base_revision == 0 {
            if self.base_v3.is_some()
                || self.base_blob_id.is_some()
                || self.base_hash.is_some()
                || old.is_some_and(|r| r.base_revision != 0 || r.remote_revision != 0)
            {
                return Err(stale());
            }
            return Ok(());
        }
        let old = old.ok_or_else(stale)?;
        let (info, blob, hash) = if old.remote_known && old.remote_revision == self.base_revision {
            (&old.remote_v3, &old.remote_blob_id, &old.remote_hash)
        } else if old.base_revision == self.base_revision {
            (&old.base_v3, &old.base_blob_id, &old.base_hash)
        } else {
            return Err(stale());
        };
        if info != &self.base_v3 || blob != &self.base_blob_id || hash != &self.base_hash {
            return Err(stale());
        }
        Ok(())
    }
}

impl Reconcile {
    pub(super) fn validate_v3_entry(&self, old: Option<&Record>) -> Result<(), Invalid> {
        let create = old.is_none()
            && self
                .dirty
                .as_ref()
                .and_then(Option::as_ref)
                .is_some_and(|p| {
                    p.op == Operation::Upsert && p.base_revision == 0 && p.v3.is_some()
                });
        if let Some(key) = self.local_v3_key
            && !create
            && !old.is_some_and(|r| r.state().editable_v3(key))
        {
            return Err(Invalid("Cannot overwrite an unresolved v3 transfer".into()));
        }
        if self.delete_entry {
            // The entry may have changed since the legacy scan selected it.
            if let Some(record) = old.filter(|r| r.has_v3()) {
                if self.local_v3_key.is_some()
                    && record.base_revision == 0
                    && self.local == record.local()
                {
                    return Ok(());
                }
                return Err(Invalid("Cannot delete v3 state with a legacy scan".into()));
            }
            return Ok(());
        }
        if let Some(local) = &self.local {
            check_owner(&self.entry_id, &local.entry_id, local.v3.is_some())?;
        }
        if let Some(Some(mutation)) = &self.dirty {
            // A fresh create has no prior snapshot to check. A replacement
            // must also keep the new revisions readable by this session.
            if let Some(key) = self.local_v3_key
                && [
                    self.local.as_ref().and_then(|row| row.v3.as_deref()),
                    mutation.v3.as_deref(),
                    mutation.base_v3.as_deref(),
                ]
                .into_iter()
                .flatten()
                .any(|info| !info.uses_key(key))
            {
                return Err(Invalid("Local edit key version unavailable".into()));
            }
            mutation.validate_target(old)?;
            check_mutation(&self.entry_id, mutation)?;
        } else if (self.dirty.is_some() || self.clear_dirty)
            && old.is_some_and(|record| record.pending_v3.is_some())
        {
            // Neither dirty: null nor clearDirty identifies the edit the scan saw.
            return Err(Invalid(
                "Cannot clear a pending v3 edit with a legacy scan".into(),
            ));
        }
        Ok(())
    }
}

impl StateInput {
    pub(super) fn validate_v3_entry(&self) -> Result<(), Invalid> {
        check_owner(&self.entry_id, &self.base.entry_id, self.base.v3.is_some())?;
        if let Some(remote) = &self.remote {
            check_owner(&self.entry_id, &remote.entry_id, remote.v3.is_some())?;
        }
        if let Some(local) = &self.local {
            check_owner(&self.entry_id, &local.entry_id, local.v3.is_some())?;
        }
        if let Some(mutation) = &self.dirty {
            check_mutation(&self.entry_id, mutation)?;
            if mutation.v3.is_some()
                && (mutation.base_revision != self.base.revision
                    || mutation.base_v3 != self.base.v3
                    || mutation.base_blob_id != self.base.blob_id
                    || mutation.base_hash != self.base.hash)
            {
                return Err(Invalid("Inconsistent pending v3 snapshot base".into()));
            }
        }
        Ok(())
    }
}

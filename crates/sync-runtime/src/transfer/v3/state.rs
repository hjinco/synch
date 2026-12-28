//! Convert authenticated revisions to vault rows and publish conditional updates.
use super::*;

pub(super) struct File {
    pub(super) revision: Revision,
    pub(super) file: FileDigest,
    pub(super) path: String,
    pub(super) version: KeyVersion,
}

impl File {
    pub(super) fn direct(&self) -> Result<Block, &'static str> {
        let Some(ContentRef::Block(id)) = self.revision.content_ref else {
            return Err("Expected a direct block");
        };
        Ok(Block {
            id,
            length: self
                .file
                .length
                .try_into()
                .map_err(|_| "Invalid direct length")?,
            sha256: self.file.sha256,
        })
    }
    pub(super) fn metadata(&self) -> Metadata {
        Metadata {
            path: self.path.clone(),
            content_key_version: Some(self.version),
            length: Some(self.file.length),
            sha256: Some(self.file.sha256),
        }
    }
    pub(super) fn row(&self, now: f64) -> RemoteRow {
        RemoteRow {
            entry_id: self.revision.entry_id.to_string(),
            revision: self.revision.revision,
            path: Some(self.path.clone()),
            deleted: false,
            blob_id: None,
            hash: Some(digest(&self.file.sha256)),
            updated_at: now,
            v3: Some(Box::new(RevisionInfo {
                metadata_key_version: self.version,
                content_key_version: Some(self.version),
                content_ref: self.revision.content_ref,
                length: Some(self.file.length),
            })),
        }
    }
    pub(super) fn resources(&self) -> Resources {
        Resources {
            entries: vec![self.revision.entry_id.to_string()],
            paths: vec![self.path.clone()],
        }
    }
}

// V2 can retain a deleted local row. V3 usually omits it. Keep the
// original row for conditional writes, but neither represents a file to
// size, read or replace when installing a later restore.
pub(super) fn clean_tombstone(state: &StateRow) -> bool {
    state.base.deleted
        && state.base.revision > 0
        && state.dirty.is_none()
        && state.local.as_ref().is_none_or(|local| local.deleted)
}

pub(super) fn installed_file(state: &StateRow) -> Option<&Row> {
    state.local.as_ref().filter(|_| !clean_tombstone(state))
}

// Keep the actual pre-install row as the compare-and-set condition. The
// journal must not reserve a deleted name that another file can now own.
pub(super) fn install_intent(old: Option<&StateRow>, entry: &str) -> StateRow {
    let mut intent = old
        .cloned()
        .unwrap_or_else(|| store::Record::empty(entry.to_owned()).state());
    if clean_tombstone(&intent) {
        intent.local = None;
    }
    intent
}

pub(super) fn installed(row: RemoteRow) -> StateInput {
    let mut local = Row::from(row.clone());
    local.revision = None;
    StateInput {
        entry_id: row.entry_id.clone(),
        base: BaseRow {
            entry_id: row.entry_id.clone(),
            revision: row.revision,
            path: row.path.clone(),
            hash: row.hash.clone(),
            v3: row.v3.clone(),
            blob_id: None,
            deleted: row.deleted,
        },
        local: (!row.deleted).then_some(local),
        remote: Some(row),
        dirty: None,
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn persist(
        &self,
        expected: Option<StateRow>,
        next: StateInput,
    ) -> Result<(), H::Error> {
        self.write_block(PushWrite::observed(expected, next, false))
            .await
    }

    /// Commit related entries atomically. The last owner can lose the
    /// session while the store is publishing the transaction. Leave that
    /// evidence for the new owner without reporting a stale completion.
    pub(super) async fn write_set(&self, writes: Vec<PushWrite>) -> Result<bool, H::Error> {
        self.check_generation()?;
        let applied = store::run(self.tables, Op::CommitPush(writes))
            .await
            .map_err(Into::into)?;
        self.check_generation()?;
        Ok(applied)
    }

    pub(super) async fn write_block(&self, write: PushWrite) -> Result<(), H::Error> {
        self.check_generation()?;
        if !self.write_journal(write).await? {
            return Err(H::invalid("Block snapshot changed"));
        }
        // The transaction may have committed while the caller lost the
        // session. Leave its durable evidence for the next owner.
        self.check_generation()
    }

    /// A host transition owns the exact encrypted request and its projected
    /// successor together. Return the successor only after the CAS and
    /// lifetime check. No second scheduler database is needed for replay.
    pub(super) async fn advance(
        &self,
        (write, next): (PushWrite, StateRow),
    ) -> Result<StateRow, H::Error> {
        self.write_block(write).await?;
        Ok(next)
    }
}

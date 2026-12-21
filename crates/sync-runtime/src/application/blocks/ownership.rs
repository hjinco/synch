//! Resolve local and remote claims together. A move may release its old
//! name while a separate create waits for that name to become available.
use super::*;
use sync_vault_store::Record;

enum Overlap {
    None,
    RecreatedSource(Box<Record>),
    PublishedSource,
    WaitingForRename,
    QueuedReplacement(Box<StateRow>),
    Other,
}

pub(super) struct Ownership {
    pub(super) state: Option<StateRow>,
    overlap: Overlap,
}

impl Ownership {
    pub(super) fn exclusive(&self) -> bool {
        matches!(self.overlap, Overlap::None)
    }

    pub(super) fn waiting_for_rename(&self) -> bool {
        matches!(self.overlap, Overlap::WaitingForRename)
    }

    /// Return the new draft and the unsent deletion, in that order,
    /// regardless of which side was selected first.
    pub(super) fn replacement(&self) -> Option<(&StateRow, &StateRow)> {
        let Overlap::QueuedReplacement(other) = &self.overlap else {
            return None;
        };
        let current = self.state.as_ref()?;
        Some(if current.base.revision == 0 {
            (current, other)
        } else {
            (other, current)
        })
    }

    pub(super) fn recreated_source(&self) -> bool {
        matches!(self.overlap, Overlap::RecreatedSource(_))
    }

    pub(super) fn published_source(&self) -> bool {
        matches!(self.overlap, Overlap::PublishedSource)
    }

    pub(super) fn into_source_draft(self) -> Option<Box<Record>> {
        match self.overlap {
            Overlap::RecreatedSource(record) => Some(record),
            _ => None,
        }
    }

    // The old path is part of the lock set, but it must never be read,
    // removed or replaced on behalf of the moved file.
    pub(super) fn permits(&self, touched: &[&str]) -> bool {
        if self.exclusive() {
            return true;
        }
        (self.recreated_source() || self.published_source())
            && self
                .state
                .as_ref()
                .and_then(|s| s.base.path.as_deref())
                .is_some_and(|base| {
                    let key = rules::path_alias_key(base);
                    touched.iter().all(|p| rules::path_alias_key(p) != key)
                })
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // A journaled replacement may already point at the newer authenticated
    // head. The installed base still identifies the source of the move.
    fn shares_source(&self, moved: &StateRow, draft: &StateRow) -> bool {
        let Some(base) = moved.base.path.as_deref() else {
            return false;
        };
        moved.base.v3.is_some()
            && !moved.base.deleted
            && (moved.remote_matches_live_v3_base()
                || moved
                    .remote
                    .as_ref()
                    .is_some_and(|r| r.v3.is_some() && r.revision > moved.base.revision))
            && moved
                .dirty
                .as_ref()
                .is_some_and(|p| p.op == Operation::Upsert && p.v3.is_some())
            && moved
                .local
                .as_ref()
                .and_then(|l| l.path.as_deref())
                .is_some_and(|path| rules::path_alias_key(path) != rules::path_alias_key(base))
            && self.queued_create(draft, base)
    }

    fn queued_create(&self, draft: &StateRow, path: &str) -> bool {
        draft.base.revision == 0
            && draft.base.path.is_none()
            && draft.local.as_ref().and_then(|l| l.path.as_deref()) == Some(path)
            && draft.dirty.as_ref().is_some_and(|p| p.queued_block())
            && draft.editable_v3(self.version)
            && draft.matches_upload(self.vault)
    }

    // Once a move or deletion releases the remote name, it is
    // absent from both live indexes. An independent create there may
    // have committed before the interrupted move can finish.
    fn source_was_published(moved: &StateRow, other: &StateRow) -> bool {
        let Some(base) = moved.base.path.as_deref() else {
            return false;
        };
        let away = |name: &str| rules::path_alias_key(name) != rules::path_alias_key(base);
        moved.base.v3.is_some()
            && !moved.base.deleted
            && moved
                .local
                .as_ref()
                .and_then(|l| l.live_path())
                .is_some_and(away)
            && moved.remote.as_ref().is_some_and(|r| {
                r.v3.is_some()
                    && r.revision > moved.base.revision
                    && (r.deleted || r.path.as_deref().is_some_and(away))
            })
            && other.remote_matches_live_v3_base()
            && other.base.path.as_deref() == Some(base)
            && other.local.as_ref().and_then(|l| l.live_path()) == Some(base)
    }

    fn replaces_delete(&self, draft: &StateRow, deletion: &StateRow) -> bool {
        deletion
            .dirty
            .as_ref()
            .is_some_and(|p| p.op == Operation::Delete)
            && deletion.editable_v3(self.version)
            && deletion.matches_upload(self.vault)
            && deletion
                .base
                .path
                .as_deref()
                .is_some_and(|p| self.queued_create(draft, p))
    }

    fn overlap(
        &self,
        state: Option<&StateRow>,
        mut others: impl Iterator<Item = Record>,
    ) -> Overlap {
        let Some(other) = others.next() else {
            return Overlap::None;
        };
        // Source, target and installed base may share a spelling. Repeated
        // lookups must describe exactly the same competing record.
        let Some(state) = state.filter(|_| others.all(|r| r == other)) else {
            return Overlap::Other;
        };
        let competing = other.state();
        if self.shares_source(state, &competing) {
            Overlap::RecreatedSource(Box::new(other))
        } else if Self::source_was_published(state, &competing) {
            Overlap::PublishedSource
        } else if self.shares_source(&competing, state) {
            Overlap::WaitingForRename
        } else if self.replaces_delete(state, &competing) || self.replaces_delete(&competing, state)
        {
            Overlap::QueuedReplacement(Box::new(competing))
        } else {
            Overlap::Other
        }
    }

    pub(super) async fn snapshot(&self, id: Id, path: &str) -> Result<Option<StateRow>, H::Error> {
        self.owned(id, &[path]).await
    }

    pub(super) async fn owned(&self, id: Id, paths: &[&str]) -> Result<Option<StateRow>, H::Error> {
        let owner = self.ownership(id, paths).await?;
        if !owner.exclusive() {
            return Err(H::invalid("Block path ownership changed"));
        }
        Ok(owner.state)
    }

    pub(super) async fn ownership(&self, id: Id, paths: &[&str]) -> Result<Ownership, H::Error> {
        let entry = id.to_string();
        let mut lookups = vec![Lookup::Id(entry.clone())];
        for &path in paths {
            lookups.extend([
                Lookup::LocalPath(path.into()),
                Lookup::RemotePath(path.into()),
            ]);
        }
        let mut rows = self.read_owners(lookups).await?.into_iter();
        let mut matches = rows.next().unwrap();
        let record = matches.pop();
        if !matches.is_empty() || record.as_ref().is_some_and(|r| r.entry_id != entry) {
            return Err(H::invalid("Mismatched block owner"));
        }
        if record.as_ref().is_some_and(|r| {
            r.dirty && !r.has_pending()
                || [
                    r.local_path.as_deref(),
                    r.remote_path.as_deref().filter(|_| !r.remote_deleted),
                    // Once a move has durably detached the source, a
                    // pending create owns only the remote destination.
                    r.base_path.as_deref().filter(|_| {
                        r.local_known
                            || r.dirty
                            || r.remote_v3.is_none()
                            || r.remote_revision <= r.base_revision
                    }),
                ]
                .into_iter()
                .flatten()
                .any(|p| !paths.contains(&p))
        }) {
            return Err(H::invalid("Block path ownership changed"));
        }
        let state = record.map(|r| r.state());
        let overlap = self.overlap(
            state.as_ref(),
            rows.flatten().filter(|r| r.entry_id != entry),
        );
        Ok(Ownership { state, overlap })
    }

    // A durable journal can yield to a store change. Check the identity
    // again at publication, before the host compares the actual bytes.
    pub(super) async fn still_owned(
        &self,
        expected: &StateRow,
        paths: &[&str],
    ) -> Result<bool, H::Error> {
        self.still_owns_files(expected, paths, paths).await
    }

    pub(super) async fn still_owns_files(
        &self,
        expected: &StateRow,
        paths: &[&str],
        touched: &[&str],
    ) -> Result<bool, H::Error> {
        let id = expected.entry_id.parse().map_err(H::invalid)?;
        let owner = self.ownership(id, paths).await?;
        self.check_generation()?;
        Ok(owner.permits(touched) && owner.state.as_ref() == Some(expected))
    }
}

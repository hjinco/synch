//! Resolve local and remote claims together. A move may release its old
//! name while a separate create waits for that name to become available.
use super::*;
use sync_vault_store::Record;

// A completed name rotation releases the old path while the verified
// base bytes are still waiting for a newer payload at the new path.
pub(super) fn rotated_payload(state: &StateRow) -> bool {
    let (Some(head), Some(local)) = (&state.remote, &state.local) else {
        return false;
    };
    let base = &state.base;
    !base.deleted
        && base.revision > 0
        && base.v3.is_some()
        && base.path.is_some()
        && !head.deleted
        && head.revision > base.revision
        && head.v3.is_some()
        && head.path != base.path
        && head.path.is_some()
        && state.dirty.is_none()
        && local.live_path() == head.path.as_deref()
        && local.hash.is_some()
        && local.hash == base.hash
        && local.v3 == base.v3
}

enum Overlap {
    None,
    RecreatedSource(Box<Record>),
    PublishedSource,
    ReplacedByMove(Box<StateRow>),
    WaitingForRename,
    QueuedReplacement(Box<StateRow>),
    LocalDraft(Box<StateRow>),
    Other,
}

pub(super) struct Ownership {
    pub(super) state: Option<StateRow>,
    overlap: Overlap,
}

impl Ownership {
    pub(super) fn local_draft(&self) -> Option<&StateRow> {
        match &self.overlap {
            Overlap::LocalDraft(draft) => Some(draft),
            _ => None,
        }
    }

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

    pub(super) fn replaced_by_move(&self) -> bool {
        self.replacing_move().is_some()
    }

    pub(super) fn replacing_move(&self) -> Option<&StateRow> {
        match &self.overlap {
            Overlap::ReplacedByMove(moved) => Some(moved),
            _ => None,
        }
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

fn unsent_legacy_upsert(state: &StateRow) -> bool {
    let (Some(local), Some(pending)) = (&state.local, &state.dirty) else {
        return false;
    };
    !state.has_v3()
        && local.live_path().is_some()
        && pending.queued_v2()
        && pending.op == Operation::Upsert
        && !pending.deleted_after_v2()
        && pending.blocked.is_none()
        && pending.matches_source(local, &state.base)
}

fn unsent_legacy_create(state: &StateRow, path: &str) -> bool {
    state.base.revision == 0
        && state.base.path.is_none()
        && state.remote.is_none()
        && state.local.as_ref().and_then(Row::live_path) == Some(path)
        && unsent_legacy_upsert(state)
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // A journaled replacement may already point at the newer authenticated
    // head. The installed base still identifies the source of the move.
    fn shares_source(&self, moved: &StateRow, draft: &StateRow) -> bool {
        let Some(base) = moved.base.path.as_deref() else {
            return false;
        };
        if moved.base.deleted
            || moved
                .local
                .as_ref()
                .and_then(|l| l.path.as_deref())
                .is_none_or(|path| rules::path_alias_key(path) == rules::path_alias_key(base))
        {
            return false;
        }
        // Conversion and publication can happen in separate turns. Keep
        // the new file at the source independent throughout both steps.
        let create = self.queued_create(draft, base) || unsent_legacy_create(draft, base);
        if moved.base.v3.is_none() {
            return create
                && unsent_legacy_upsert(moved)
                && moved.remote.as_ref().is_some_and(|r| {
                    moved.base.matches_live_source(r) && r.path == moved.base.path
                });
        }
        (create || self.following_move(moved, draft, base))
            && (moved.remote_matches_live_v3_base()
                || moved
                    .remote
                    .as_ref()
                    .is_some_and(|r| r.v3.is_some() && r.revision > moved.base.revision))
            && moved
                .dirty
                .as_ref()
                .is_some_and(|p| p.op == Operation::Upsert && p.v3.is_some())
    }

    // A third published file may have moved into the old name while
    // the first move was being recovered. Its own base must be separate
    // from both ends of the move. Never treat a swap as a free path.
    fn following_move(&self, moved: &StateRow, next: &StateRow, path: &str) -> bool {
        let Some(original) = next.base.path.as_deref() else {
            return false;
        };
        let key = rules::path_alias_key(original);
        key != rules::path_alias_key(path)
            && moved
                .local
                .as_ref()
                .and_then(Row::live_path)
                .is_some_and(|p| rules::path_alias_key(p) != key)
            && next.local.as_ref().and_then(Row::live_path) == Some(path)
            && next
                .dirty
                .as_ref()
                .is_some_and(|p| p.queued_block() && p.op == Operation::Upsert)
            && next.remote_matches_live_v3_base()
            && next.editable_v3(self.version)
            && next.matches_upload(self.vault)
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

    fn moves_onto_delete(&self, moved: &StateRow, deletion: &StateRow) -> bool {
        let Some(path) = moved.local.as_ref().and_then(Row::live_path) else {
            return false;
        };
        moved.base.path.as_deref().is_some_and(|base| base != path)
            && moved.remote_matches_live_v3_base()
            && moved
                .dirty
                .as_ref()
                .is_some_and(|p| p.op == Operation::Upsert)
            && (moved.editable_v3(self.version)
                || moved.keys_available(self.version)
                    && deletion
                        .entry_id
                        .parse()
                        .ok()
                        .and_then(|id| moved.displacement(self.vault, id))
                        .is_some())
            && moved.matches_upload(self.vault)
            && deletion.deleting_v3_path(path, self.version)
    }

    // A save hint can select the second move first. Wait until the
    // deletion or preceding move has released its remote name.
    pub(super) async fn waits_for_destination(&self, moved: &StateRow) -> Result<bool, H::Error> {
        let Some(path) = moved.local.as_ref().and_then(Row::live_path) else {
            return Ok(false);
        };
        if moved.base.path.as_deref().is_none_or(|base| base == path) {
            return Ok(false);
        }
        let rows = self
            .read_owners(vec![Lookup::RemotePath(path.to_owned())])
            .await?;
        Ok(rows.into_iter().flatten().any(|r| {
            let previous = r.state();
            // A reciprocal move is not a recreated source. Both entries
            // must wait for a closed group, including on receipt replay.
            let moving = previous.entry_id != moved.entry_id
                && previous.remote_matches_live_v3_base()
                && previous.base.path.as_deref() == Some(path)
                && previous
                    .dirty
                    .as_ref()
                    .is_some_and(|p| p.op == Operation::Upsert)
                && previous
                    .local
                    .as_ref()
                    .and_then(Row::live_path)
                    .is_some_and(|dest| dest != path);
            moving
                || self.moves_onto_delete(moved, &previous)
                || self.shares_source(&previous, moved)
        }))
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
        if others.any(|r| r != other) {
            return Overlap::Other;
        }
        let competing = other.state();
        let Some(state) = state else {
            // A first scan can assign an independent ID before the first pull.
            // Never absorb a published owner, a move or a possible dispatch.
            // A validated planning attempt is still queued. Sending and
            // committing attempts cannot pass queued_create.
            if let Some(path) = competing.local.as_ref().and_then(Row::live_path)
                && (self.queued_create(&competing, path) || unsent_legacy_create(&competing, path))
            {
                return Overlap::LocalDraft(Box::new(competing));
            }
            return Overlap::Other;
        };
        if self.shares_source(state, &competing) {
            Overlap::RecreatedSource(Box::new(other))
        } else if Self::source_was_published(state, &competing) {
            Overlap::PublishedSource
        } else if self.moves_onto_delete(&competing, state) {
            Overlap::ReplacedByMove(Box::new(competing))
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
            return Err(H::invalidated(TransferChange::PathOwner));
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
        let state = record.as_ref().map(Record::state);
        if let (Some(r), Some(s)) = (&record, &state) {
            // A confirmed deletion releases its old name. A journaled
            // restore still owns its live remote destination.
            let deleted = clean_tombstone(s);
            // A move can durably release its source before publication.
            let detached =
                r.has_pending_install() && !r.dirty && (!r.local_known || rotated_payload(s));
            let names = [
                r.local_path.as_deref().filter(|_| !deleted),
                r.remote_path.as_deref().filter(|_| !r.remote_deleted),
                r.base_path.as_deref().filter(|_| !deleted && !detached),
            ];
            if r.dirty && !r.has_pending()
                || names.into_iter().flatten().any(|p| !paths.contains(&p))
            {
                return Err(H::invalidated(TransferChange::PathOwner));
            }
        }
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

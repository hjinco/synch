//! Resolve local and remote claims together. A move may release its old
//! name while a separate create waits for that name to become available.
use super::*;
mod index;
use sync_core::planner::ownership::{Edit, Name, Overlap as Relation, Owner, Remote as Known};
use sync_vault_store::Record;

// A completed name rotation releases the old path while the verified
// base bytes are still waiting for a newer payload at the new path.
pub(super) fn rotated_payload(state: &StateRow) -> bool {
    state.dirty.is_none() && journal_at_local(state)
}

// The queued edit must still describe the verified local bytes. An active
// upload, a displacement or a partial draft cannot participate in a swap.
pub(super) fn rotation_source(state: &StateRow, local: &Row) -> bool {
    local.hash.is_some()
        && match &state.dirty {
            None => local.hash == state.base.hash && local.v3 == state.base.v3,
            Some(p) => {
                p.queued_block()
                    && p.blocked.is_none()
                    && p.upload_attempt().is_none()
                    && !p.displacing()
                    && p.matches_v3_edit(local, &state.base)
            }
        }
}

pub(super) fn journal_at_local(state: &StateRow) -> bool {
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
        && local.live_path() == head.path.as_deref()
        && rotation_source(state, local)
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

fn name(path: &str) -> Name<'_> {
    Name {
        path,
        alias: rules::path_alias_key(path),
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // Only competing records need this projection. A displacement proof
    // is bound to the particular peer, never just to its former spelling.
    fn owner<'s>(&self, state: &'s StateRow, peer: Option<&StateRow>) -> Owner<'s> {
        let base = state.base.path.as_deref().map(name);
        let local = state
            .local
            .as_ref()
            .and_then(|l| l.path.as_deref())
            .map(name);
        let remote = match &state.remote {
            None => Known::Unknown,
            Some(_) if state.remote_matches_live_v3_base() => Known::Installed,
            Some(r) if state.base.matches_live_source(r) && r.path == state.base.path => {
                Known::LegacyBase
            }
            Some(r) if r.v3.is_some() && r.revision > state.base.revision => Known::Journal {
                released_source: r.deleted
                    || r.path.as_deref().is_some_and(|p| {
                        base.as_ref()
                            .is_some_and(|n| n.alias != rules::path_alias_key(p))
                    }),
            },
            _ => Known::Other,
        };
        let edit = match &state.dirty {
            None => Edit::None,
            Some(p) if p.op == Operation::Delete => Edit::Delete {
                verified: base
                    .as_ref()
                    .is_some_and(|n| state.deleting_v3_path(n.path, self.version)),
            },
            Some(p) => Edit::Upsert {
                versioned: p.v3.is_some(),
                queued: p.queued_block(),
                unsent_legacy: unsent_legacy_upsert(state),
            },
        };
        let bound = state.dirty.is_some() && state.matches_upload(self.vault);
        Owner {
            journal_at_local: matches!(
                remote,
                Known::Journal {
                    released_source: true
                }
            ) && state.keys_available(self.version)
                && journal_at_local(state),
            base,
            local,
            remote,
            edit,
            live: state.local.as_ref().and_then(Row::live_path).is_some(),
            new: state.base.revision == 0,
            legacy: state.base.v3.is_none(),
            deleted: state.base.deleted,
            editable: bound && state.editable_v3(self.version),
            displaced_by_peer: bound
                && state.dirty.as_ref().is_some_and(|p| p.displacing())
                && state.keys_available(self.version)
                && peer
                    .and_then(|other| other.entry_id.parse().ok())
                    .and_then(|id| state.displacement(self.vault, id))
                    .is_some(),
        }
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
            self.owner(moved, Some(&previous)).waits_for(
                &self.owner(&previous, None),
                previous.entry_id == moved.entry_id,
            )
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
        let current = state.map(|s| self.owner(s, None));
        let peer = self.owner(&competing, state);
        match Owner::overlap(current.as_ref(), &peer) {
            Relation::LocalDraft => Overlap::LocalDraft(Box::new(competing)),
            Relation::RecreatedSource => Overlap::RecreatedSource(Box::new(other)),
            Relation::PublishedSource => Overlap::PublishedSource,
            Relation::ReplacedByMove => Overlap::ReplacedByMove(Box::new(competing)),
            Relation::WaitingForRename => Overlap::WaitingForRename,
            Relation::QueuedReplacement => Overlap::QueuedReplacement(Box::new(competing)),
            Relation::Other => Overlap::Other,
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
                r.has_pending_install() && !r.is_dirty() && (!r.local_known || rotated_payload(s));
            let names = [
                r.local_path.as_deref().filter(|_| !deleted),
                r.remote_path.as_deref().filter(|_| !r.remote_deleted),
                r.base_path.as_deref().filter(|_| !deleted && !detached),
            ];
            if r.is_dirty() && !r.has_pending()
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
        Ok(!self.coordinator.recovery_pending(&expected.entry_id)
            && owner.permits(touched)
            && owner.state.as_ref() == Some(expected))
    }
}

//! Resolve path ownership before choosing content or touching the vault.
//! Only resolved placements reach a batch. A deferred claim stays in the window.
use super::*;

/// A local draft can be adopted. A published owner must move, be explicitly
/// superseded, or keep its path while the incoming entry gets a conflict copy.
pub(super) enum Owner {
    Vacant,
    Draft(Box<Adoption>),
    Tracked { row: Row, moved: bool },
}

pub(super) struct PathClaim {
    pub index: usize,
    pub item: Entry,
    pub existing: Option<Row>,
    pub owner: Owner,
}

#[derive(Clone, Debug)]
pub(super) enum Placement {
    Remove,
    Install,
    Move(Move),
    Adopt { draft: Box<Adoption>, alias: bool },
    Supersede { owner: Row, movement: Option<Move> },
    Conflict { path: String },
}

impl Placement {
    pub fn movement(&self) -> Option<Move> {
        match self {
            Self::Move(kind) => Some(*kind),
            Self::Adopt { alias: true, .. } => Some(Move::Alias),
            Self::Supersede { movement, .. } => *movement,
            _ => None,
        }
    }

    pub fn adopted(&self) -> Option<&Adoption> {
        match self {
            Self::Adopt { draft, .. } => Some(draft),
            _ => None,
        }
    }

    pub fn displaced(&self) -> Option<&Row> {
        match self {
            Self::Supersede { owner, .. } => Some(owner),
            _ => None,
        }
    }

    pub fn previous_owner(&self) -> Option<&Row> {
        self.adopted()
            .map(|a| &a.entry)
            .or_else(|| self.displaced())
    }
}

impl Plan {
    /// The authenticated path remains available even for a tombstone or a
    /// collision. Only this destination is eligible for installation.
    pub fn path(&self) -> Option<&str> {
        match &self.placement {
            Placement::Remove => None,
            Placement::Conflict { path } => Some(path),
            _ => Some(&self.item.metadata.path),
        }
    }

    pub fn old_path(&self) -> Option<&str> {
        self.existing.as_ref()?.live_path()
    }

    pub fn removal(&self) -> Option<&str> {
        self.old_path()
            .filter(|path| self.placement.movement().is_none() && Some(*path) != self.path())
    }
}

// Check ownership before reading or decrypting the pending mutation.
fn can_adopt(owner: &Row, path: &str) -> bool {
    owner.revision == Some(0) && !owner.deleted && owner.path.as_deref() == Some(path)
}

fn adoption(
    owner: &Row,
    pending: Pending,
    local: &Metadata,
    remote: &Metadata,
) -> Option<Adoption> {
    if local.path != remote.path || local.hash.as_deref().is_none_or(str::is_empty) {
        return None;
    }
    Some(Adoption {
        entry: owner.clone(),
        pending,
        hash_matches: local.hash == remote.hash && owner.hash == remote.hash,
    })
}

fn move_source<'a>(row: &'a Row, to: &str) -> Option<&'a str> {
    row.live_path().filter(|p| *p != to)
}

impl<I: Planning> PullService<'_, I> {
    async fn adopt(&self, item: &Entry, owner: &Row) -> Result<Option<Adoption>, I::Error> {
        if !can_adopt(owner, &item.metadata.path) {
            return Ok(None);
        }
        let Some(pending) = self
            .io
            .dirty(&owner.entry_id)
            .await?
            .filter(|p| p.op == sync_content::Operation::Upsert)
        else {
            return Ok(None);
        };
        let metadata = self.io.pending_metadata(&pending).await?;
        Ok(adoption(owner, pending, &metadata, &item.metadata))
    }
    async fn movement(&self, row: &Row, to: &str, owner: &Owner) -> Result<Option<Move>, I::Error> {
        let Some(from) = move_source(row, to) else {
            return Ok(None);
        };
        if !self.io.exists(from).await? {
            return Ok(None);
        }
        if self.io.exists(to).await? {
            return Ok(self.io.same(from, to).await?.then_some(Move::Alias));
        }
        Ok(
            (!matches!(owner, Owner::Draft(_)) && self.io.dirty(&row.entry_id).await?.is_none())
                .then_some(Move::Rename),
        )
    }

    pub(super) async fn path_owner(
        &self,
        selection: &mut DeferredFiles,
        item: &Entry,
    ) -> Result<Owner, I::Error> {
        let Some(row) = self
            .io
            .owner(&item.metadata.path)
            .await?
            .filter(|o| o.entry_id != item.id())
        else {
            return Ok(Owner::Vacant);
        };
        Ok(match self.adopt(item, &row).await? {
            Some(draft) => Owner::Draft(Box::new(draft)),
            None => Owner::Tracked {
                moved: selection
                    .moved(self.io, &row.entry_id, &item.metadata.path)
                    .await?,
                row,
            },
        })
    }

    async fn requested_placement(
        &self,
        existing: Option<&Row>,
        path: &str,
        owner: Owner,
        decision: Destination,
    ) -> Result<Placement, I::Error> {
        let movement = match existing {
            Some(row) => self.movement(row, path, &owner).await?,
            None => None,
        };
        Ok(match owner {
            Owner::Draft(draft) => Placement::Adopt {
                draft,
                alias: movement == Some(Move::Alias),
            },
            Owner::Tracked { row, .. } if decision == Destination::Supersede => {
                Placement::Supersede {
                    owner: row,
                    movement,
                }
            }
            _ => movement.map_or(Placement::Install, Placement::Move),
        })
    }

    pub(super) async fn place(
        &self,
        claims: impl Iterator<Item = (PathClaim, PullAction)>,
    ) -> Result<(Vec<Plan>, Vec<Entry>), I::Error> {
        let io = self.io;
        let mut plans = vec![];
        let mut deferred = vec![];
        for (claim, action) in claims {
            let PathClaim {
                item,
                mut existing,
                owner,
                ..
            } = claim;
            let path = &item.metadata.path;
            let reserved = self.claims.borrow().contains(path);
            let decision = action.destination(reserved);
            super::evidence::placement(
                self.coordinator.trace(),
                item.id(),
                path,
                &action,
                reserved,
                decision,
            );
            // Never let a hidden source participate in a move or removal.
            if !matches!(decision, Destination::Defer | Destination::Rollback)
                && let Some(old) = existing.as_ref().and_then(|r| r.path.as_deref())
                && (io.excluded(old).await? || io.hidden(old).await?)
            {
                existing = None
            }
            let placement = match decision {
                Destination::Defer => {
                    deferred.push(item);
                    continue;
                }
                Destination::Rollback => {
                    let revision = existing
                        .and_then(|r| r.revision)
                        .ok_or_else(|| I::invalid("Missing local revision for rollback"))?;
                    io.rollback(item.rollback(revision))?;
                    continue;
                }
                Destination::Delete => Placement::Remove,
                Destination::Conflict => Placement::Conflict {
                    path: self.remote_conflict_path(path).await?,
                },
                Destination::Apply | Destination::Supersede => {
                    if path.is_empty() {
                        return Err(I::invalid(&format!(
                            "Entry state {}@{} has no target path.",
                            item.id(),
                            item.state.revision
                        )));
                    }
                    self.claim(path);
                    self.requested_placement(existing.as_ref(), path, owner, decision)
                        .await?
                }
            };
            plans.push(Plan {
                item,
                existing,
                placement,
                stored: None,
                content: Content::None,
                resolution: Default::default(),
            });
        }
        Ok((plans, deferred))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owner() -> Row {
        Row {
            path: Some("note".into()),
            revision: Some(0),
            hash: Some("h".into()),
            ..Row::default()
        }
    }

    #[test]
    fn only_live_unpublished_owners_at_the_target_can_be_adopted() {
        let mut row = owner();
        assert!(can_adopt(&row, "note"));
        assert!(!can_adopt(&row, "other"));
        row.deleted = true;
        assert!(!can_adopt(&row, "note"));
        row.deleted = false;
        for revision in [None, Some(1)] {
            row.revision = revision;
            assert!(!can_adopt(&row, "note"));
        }
    }

    #[test]
    fn adoption_requires_valid_local_metadata_but_allows_divergent_content() {
        let pending = Pending {
            created_at: None,
            entry_id: "local".into(),
            op: sync_content::Operation::Upsert,
            base_revision: 0,
            blob_id: None,
            mutation_id: "mutation".into(),
            encrypted_metadata: String::new(),
        };
        let remote = Metadata {
            path: "note".into(),
            hash: Some("h".into()),
        };
        let decide = |row: &Row, local: &Metadata| {
            adoption(row, pending.clone(), local, &remote).map(|a| a.hash_matches)
        };
        assert_eq!(decide(&owner(), &remote), Some(true));
        assert_eq!(
            decide(
                &Row {
                    hash: None,
                    ..owner()
                },
                &remote
            ),
            Some(false)
        );
        let mut local = remote.clone();
        local.hash = Some("edited".into());
        assert_eq!(decide(&owner(), &local), Some(false));
        local.path = "other".into();
        assert_eq!(decide(&owner(), &local), None);
        local.path = remote.path.clone();
        for hash in [None, Some(String::new())] {
            local.hash = hash;
            assert_eq!(decide(&owner(), &local), None);
        }
    }

    #[test]
    fn move_requires_a_live_distinct_source() {
        assert_eq!(move_source(&owner(), "other"), Some("note"));
        assert_eq!(move_source(&owner(), "note"), None);
        assert_eq!(
            move_source(
                &Row {
                    deleted: true,
                    ..owner()
                },
                "other"
            ),
            None
        );
        assert_eq!(
            move_source(
                &Row {
                    path: Some(String::new()),
                    ..owner()
                },
                "other"
            ),
            None
        );
    }
}

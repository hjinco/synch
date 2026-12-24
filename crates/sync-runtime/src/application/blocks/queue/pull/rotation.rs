//! Resolve blocked renames after the complete listing, or from durable
//! installation records before pulling newer revisions.
use super::*;
use crate::pull::{Marker, PathFilter};
use sync_core::namespace::rotation::{self, Position};

pub(super) type Moves = BTreeMap<String, (u64, RemoteRow)>;

fn rotations(moves: &Moves) -> Vec<Vec<&str>> {
    let edges = moves
        .iter()
        .filter_map(|(source, (_, head))| Some((source.as_str(), head.path.as_deref()?)));
    rotation::cycles(edges)
}

impl<H: Host, T: Tables<Error: Into<H::Error>>, S: PullStore<Error = H::Error>> Queue<'_, H, T, S> {
    pub(super) async fn resume_cycles(&self, moves: &Moves) -> Result<(), H::Error> {
        for paths in rotations(moves) {
            if let Err(error) = self.rotate(moves, &paths, true).await
                && !self.blocks.host.defer_install_error(&error)?
            {
                return Err(error);
            }
        }
        Ok(())
    }

    pub(super) async fn finish_cycles(
        &self,
        run: &mut Pull,
        deferred: &mut Option<u64>,
    ) -> Result<(), H::Error> {
        if run.moves.is_empty() {
            return Ok(());
        }
        let moves = std::mem::take(&mut run.moves);
        let mut completed = HashSet::new();
        for paths in rotations(&moves) {
            match self.rotate(&moves, &paths, false).await {
                Err(e) if self.blocks.host.defer_install_error(&e)? => continue,
                Ok(false) => continue,
                Err(e) => return Err(e),
                Ok(true) => {}
            }
            completed.extend(paths);
        }
        // Keep the earliest unresolved sequence, including open chains.
        for (path, (seq, head)) in &moves {
            let id = head.entry_id.parse().map_err(H::invalid)?;
            let done = completed.contains(path.as_str());
            let result = if done && let Some((remote, target)) = run.replacements.remove(&id) {
                Box::pin(self.apply_file(remote, target, None)).await
            } else {
                Ok(done)
            };
            self.applied(id, *seq, result, deferred, run)?;
        }
        self.finish_page(&mut run.replay).await
    }

    pub(super) async fn apply_rename(
        &self,
        remote: Remote,
        target: Target,
        record: &store::Record,
        seq: u64,
        deferred: &mut Option<u64>,
        run: &mut Pull,
    ) -> Result<(), H::Error> {
        let source = record.base_path.as_deref().unwrap();
        let id = remote.entry_id;
        let row = target.row.clone();
        let changed = !revision::same_content(&record.base(), &row);
        let result = if changed
            && store::local_at(self.blocks.tables, &target.path)
                .await
                .map_err(Into::into)?
                .is_some_and(|r| r.entry_id != row.entry_id)
        {
            // Defer expensive content downloads until all owners have moved.
            self.protect_uninstalled_path(target.revision, target.path.clone())
                .await?;
            run.replacements.insert(id, (remote, target));
            Ok(false)
        } else {
            self.apply_file(remote, target, None).await
        };
        self.check()?;
        if matches!(result, Ok(false))
            && (!changed || run.replacements.contains_key(&id))
            && !run.moves.contains_key(source)
        {
            // The ordinary installer may have protected the occupied path.
            // Clear its marker only after all identities are durable.
            if !self.read_only && self.store.deferred() {
                run.replay.protect(
                    id,
                    Marker {
                        entry_id: row.entry_id.clone(),
                        path: row.path.clone().unwrap(),
                        revision: row.revision,
                    },
                );
            }
            run.installs.remove(&row.entry_id);
            run.moves.insert(source.into(), (seq, row));
            return Ok(());
        }
        self.applied(id, seq, result, deferred, run)
    }

    async fn rotate(
        &self,
        moves: &Moves,
        order: &[&str],
        replay_only: bool,
    ) -> Result<bool, H::Error> {
        let blocks = &self.blocks;
        let mut paths = Paths::default();
        for &path in order {
            if !paths.add(path)
                || blocks.host.config_path(path)? != rules::ConfigPath::Ordinary
                || self.excluded(path).await?
            {
                return Ok(false);
            }
        }
        let resources = Resources {
            entries: order.iter().map(|p| moves[*p].1.entry_id.clone()).collect(),
            paths: order.iter().map(|p| (*p).to_owned()).collect(),
        };
        let rows = blocks
            .read_owners(resources.entries.iter().cloned().map(Lookup::Id).collect())
            .await?;
        let mut sides = Vec::with_capacity(order.len());
        for (&source, records) in order.iter().zip(&rows) {
            let Some(side) = Side::new(records, &moves[source].1, source, blocks.version) else {
                return Ok(false);
            };
            if self.read_only && side.state.dirty.is_some() {
                return Ok(false);
            }
            sides.push(side);
        }
        if sides.len() != order.len()
            || sides.iter().any(|s| s.journaled() != sides[0].journaled())
            || replay_only && !sides[0].journaled()
        {
            return Ok(false);
        }
        rotation::order(&mut sides, |s| (&s.head.entry_id, &s.hash));
        let limit = sides.iter().map(|s| s.length).max().unwrap();
        let Some(cost) = blocks.move_cost(limit) else {
            return Ok(false);
        };
        let mut attempt = blocks
            .reserved(
                sides[0].source,
                cost,
                Purpose::Other,
                stages::OperationKind::Metadata { upload: false },
            )
            .await?;
        attempt.host.limit_verification(limit);
        let _guard = blocks.coordinator.acquire(&resources, &[]).await.unwrap();
        self.check()?;
        if !attempt.owns_cycle(&sides).await? {
            return Ok(false);
        }
        let _hold = self.events.hold(order.iter().copied());
        attempt.exchange(sides).await
    }
}

struct Side<'a> {
    state: StateRow,
    head: &'a RemoteRow,
    source: &'a str,
    revision: Revision,
    hash: String,
    length: u64,
}

impl<'r> Side<'r> {
    fn new(
        rows: &[store::Record],
        head: &'r RemoteRow,
        source: &'r str,
        version: KeyVersion,
    ) -> Option<Self> {
        let [record] = rows else { return None };
        let state = record.state();
        let local = state.local.as_ref()?;
        let verified = match &state.dirty {
            None => local.hash == state.base.hash && local.v3 == state.base.v3,
            Some(p) => {
                p.queued_block()
                    && p.blocked.is_none()
                    && p.upload_attempt().is_none()
                    && !p.displacing()
                    && state.merge_output().is_none()
                    && p.matches_v3_edit(local, &state.base)
            }
        };
        if !verified
            || record.entry_id != head.entry_id
            || record.dirty != state.dirty.is_some()
            || state.base.path.as_deref() != Some(source)
            || state.base.revision == 0
            || state.base.revision >= head.revision
            || state.base.v3.is_none()
            || (!revision::same_content(&state.base, head) && state.dirty.is_some())
            || local.live_path() != Some(source)
            || !state.keys_available(version)
            || !(state.remote_matches_live_v3_base() || state.remote.as_ref() == Some(head))
        {
            return None;
        }
        Some(Self {
            revision: Revision {
                entry_id: head.entry_id.parse().ok()?,
                revision: head.revision,
                op: Operation::Upsert,
                content_ref: head.v3.as_ref()?.content_ref,
            },
            hash: local.hash.clone()?,
            length: local.v3.as_ref()?.length?,
            state,
            head,
            source,
        })
    }

    fn journaled(&self) -> bool {
        self.state.remote.as_ref() == Some(self.head)
    }

    fn journal(&mut self) -> PushWrite {
        let old = self.state.clone();
        self.state.remote = Some(self.head.clone());
        PushWrite::observed(Some(old), self.state.clone().into(), false)
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    async fn owns_cycle(&self, sides: &[Side<'_>]) -> Result<bool, H::Error> {
        let mut reads = Vec::with_capacity(2 * sides.len());
        for f in sides {
            self.admit(f.source, false).await?;
            let writes = self.host.writes(f.source);
            if !writes.remove
                || !writes.rename
                || self.coordinator.recovery_pending(&f.state.entry_id)
            {
                return Ok(false);
            }
            reads.extend([
                Lookup::LocalPath(f.source.into()),
                Lookup::RemotePath(f.source.into()),
            ]);
        }
        let owners = self.read_owners(reads).await?;
        self.check_generation()?;
        // After the journal commit, the next file already owns this
        // destination remotely. Local claims rotate only at completion.
        Ok(owners.len() == sides.len() * 2
            && sides.iter().enumerate().all(|(i, side)| {
                let remote = if side.journaled() {
                    &sides[(i + 1) % sides.len()]
                } else {
                    side
                };
                matches!(owners[2*i].as_slice(), [r] if r.state()==side.state)
                    && matches!(owners[2*i+1].as_slice(), [r] if r.state()==remote.state)
            }))
    }

    async fn finish_side(&self, side: Side<'_>) -> Result<PushWrite, H::Error> {
        // The rotation moved verified old bytes, not the newer payload.
        // Keep the authenticated head ahead of its base until the normal
        // installer verifies the replacement at the new local name.
        if !revision::same_content(&side.state.base, side.head) {
            let mut next: StateInput = side.state.clone().into();
            let local = next.local.as_mut().unwrap();
            local.path.clone_from(&side.head.path);
            local.local_mtime = None;
            return Ok(PushWrite::observed(Some(side.state), next, false));
        }
        let mut next = installed(side.head.clone());
        if Some(&side.hash) != side.head.hash.as_ref() {
            self.draft_edit(
                &mut next,
                side.revision.entry_id,
                side.head.path.as_deref().unwrap(),
                FileDigest {
                    length: side.length,
                    sha256: crate::mutation::parse_digest(&side.hash).map_err(H::invalid)?,
                },
            )
            .await?;
            return Ok(PushWrite::observed(Some(side.state), next, false).queue_block());
        }
        Ok(PushWrite::observed(Some(side.state), next, false))
    }

    async fn matches_side(&self, path: &str, side: &Side<'_>) -> Result<bool, H::Error> {
        Ok(self.host.fits_verification(path).await?
            && self
                .stage(ResourceStage::ReadAndHash, self.host.local_hash(path))
                .await?
                == side.hash)
    }

    // Before capture all sources must match. On restart the vacancy
    // separates completed destinations from untouched sources. A staged
    // adapter can also have captured the file immediately after the gap.
    async fn position(&self, sides: &[Side<'_>]) -> Result<Option<Position>, H::Error> {
        let mut observed = Vec::with_capacity(sides.len());
        for side in sides {
            if !self.host.writer().exists(side.source).await? {
                observed.push(None);
                continue;
            }
            if !self.host.fits_verification(side.source).await? {
                return Ok(None);
            }
            let hash = self
                .stage(
                    ResourceStage::ReadAndHash,
                    self.host.local_hash(side.source),
                )
                .await?;
            observed.push(Some(hash));
        }
        let hashes: Vec<_> = sides.iter().map(|side| side.hash.as_str()).collect();
        Ok(rotation::position(&hashes, &observed, sides[0].journaled()))
    }

    async fn exchange(&self, mut sides: Vec<Side<'_>>) -> Result<bool, H::Error> {
        let Some(position) = self.position(&sides).await? else {
            return Ok(false);
        };
        if !sides[0].journaled() {
            self.commit_moves(sides.iter_mut().map(Side::journal).collect())
                .await?;
        }
        if !self.move_files(&sides, position).await? {
            return Ok(false);
        }
        for side in &sides {
            if !self
                .matches_side(side.head.path.as_deref().unwrap(), side)
                .await?
            {
                return Ok(false);
            }
        }
        if !self.owns_cycle(&sides).await? {
            return Ok(false);
        }
        let mut writes = Vec::with_capacity(sides.len());
        for side in sides {
            self.admit(side.source, false).await?;
            writes.push(self.finish_side(side).await?);
        }
        self.commit_moves(writes).await?;
        Ok(true)
    }

    async fn move_files(&self, sides: &[Side<'_>], position: Position) -> Result<bool, H::Error> {
        let (gap, staged) = match position {
            Position::Vacant { gap, staged } => (gap, staged),
            Position::Original => (0, false),
            Position::Installed => return Ok(true),
        };
        if !self.owns_cycle(sides).await? {
            return Ok(false);
        }
        let first = &sides[0];
        // Repeating capture at an absent first path verifies the protected
        // original under the same revision. Never use a visible temp name.
        if gap == 0
            && !self
                .stage(
                    ResourceStage::ReadAndHash,
                    self.host
                        .move_checked(first.source, None, &first.hash, first.revision),
                )
                .await?
        {
            return Ok(false);
        }
        for i in gap..sides.len() {
            let to = sides[i].source;
            let next = &sides[(i + 1) % sides.len()];
            self.admit(to, false).await?;
            self.admit(next.source, false).await?;
            let moved = self
                .stage(ResourceStage::ReadAndHash, async {
                    if i + 1 == sides.len() || (i == gap && staged) {
                        self.host
                            .restore_capture(to, &next.hash, next.revision)
                            .await
                    } else {
                        self.host
                            .move_checked(next.source, Some(to), &next.hash, next.revision)
                            .await
                    }
                })
                .await?;
            if !moved {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

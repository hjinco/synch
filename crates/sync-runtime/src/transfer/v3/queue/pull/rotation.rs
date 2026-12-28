//! Resolve blocked renames after the complete listing, or from durable
//! installation records before pulling newer revisions.
use super::*;
use crate::execution::observation;
use crate::execution::selection::{Marker, PathFilter};
use sync_core::{
    namespace::rotation,
    planner::{
        Planner,
        index::Component,
        pull::rotation::Rotation,
        recovery::exchange::{self, Finish, Step},
    },
};
use sync_trace::evidence::pull::{Method, Pull as Observation};

pub(super) type Moves = BTreeMap<String, (u64, RemoteRow)>;

pub(super) fn successor_source<'a>(record: &'a store::Record, head: &RemoteRow) -> Option<&'a str> {
    if !record.has_pending_install() || record.remote_deleted || record.has_chained_move() {
        return None;
    }
    exchange::successor_source(
        record.base_path.as_deref(),
        record.local_path.as_deref(),
        record.remote_path.as_deref(),
        head.path.as_deref()?,
        head.revision > record.remote_revision,
    )
}

pub(super) fn saved_move(row: &store::Record, vault: Id) -> Option<(&str, RemoteRow)> {
    let source = row.local_path.as_deref()?;
    let head = row.remote()?;
    let verified = if row.has_chained_move() {
        row.state().resuming_move(vault)
    } else {
        row.local_path == row.base_path
    };
    (verified && !head.deleted && head.path.as_deref()? != source).then_some((source, head))
}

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
                && !self.blocks.defer_install_error(None, &error)?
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
                Err(e) if self.blocks.defer_install_error(None, &e)? => continue,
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
        let successor = successor_source(record, &target.row);
        let source = successor.or(record.base_path.as_deref()).unwrap();
        let id = remote.entry_id;
        let row = target.row.clone();
        let changed = successor.is_some() || !revision::same_content(&record.base(), &row);
        let result = if changed
            && store::local_at(self.blocks.tables, &target.path)
                .await
                .map_err(Into::into)?
                .is_some_and(|r| r.entry_id != row.entry_id)
        {
            // Defer expensive content downloads until all owners have moved.
            self.protect_uninstalled_path(target.revision, target.path.clone())
                .await?;
            if successor.is_some() && !Box::pin(self.before_exchange(record, &row)).await? {
                return self.applied(id, seq, Ok(false), deferred, run);
            }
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
            run.stream.moving(&row.entry_id);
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
            let Some(side) = Side::new(
                records,
                &moves[source].1,
                source,
                blocks.version,
                blocks.vault,
            ) else {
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
        let attempt = blocks
            .reserve_move(sides[0].source, Direction::Download, cost)
            .await?;
        let _guard = blocks.coordinator.acquire(&resources).await;
        self.check()?;
        let Some(component) = attempt.cycle_owners(&sides).await? else {
            return Ok(false);
        };
        let plan = plan_moves::<H>(&sides, component, cost.bytes)?;
        let _hold = self.events.hold(order.iter().copied());
        attempt.exchange(sides, plan).await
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
        vault: Id,
    ) -> Option<Self> {
        let [record] = rows else { return None };
        let state = record.state();
        let local = state.local.as_ref()?;
        let journaled = state.remote.as_ref() == Some(head);
        let eligible = if state.base.path.as_deref() == Some(source) {
            !state.has_chained_move() && (state.remote_matches_live_v3_base() || journaled)
        } else if journaled {
            state.resuming_move(vault)
        } else {
            successor_source(record, head) == Some(source) && ownership::journal_at_local(&state)
        };
        if !eligible
            || !ownership::rotation_source(&state, local)
            || state.merge_output().is_some()
            || record.entry_id != head.entry_id
            || record.is_dirty() != state.dirty.is_some()
            || state.base.revision == 0
            || state.base.revision >= head.revision
            || state.base.v3.is_none()
            || local.live_path() != Some(source)
            || !state.keys_available(version)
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

    fn journal(&mut self, vault: Id) -> Option<PushWrite> {
        let old = self.state.clone();
        if self.state.base.path.as_deref() != Some(self.source) {
            let (write, next) = PushWrite::prepare_chained_move(old, self.head.clone(), vault)?;
            self.state = next;
            Some(write)
        } else {
            self.state.remote = Some(self.head.clone());
            Some(PushWrite::observed(
                Some(old),
                self.state.clone().into(),
                false,
            ))
        }
    }
}

// A metadata-only cycle can be restored from the same locked preimages.
// Payload changes use the capture sequence first, keeping their heads
// pending until a later installer authenticates the new bytes.
fn plan_moves<H: Host>(
    sides: &[Side<'_>],
    component: Component<&StateRow>,
    cost: u64,
) -> Result<Option<Box<Rotation>>, H::Error> {
    if sides.iter().any(|s| {
        s.state.base.path.as_deref() != Some(s.source)
            || s.head.hash.is_none()
            || !revision::same_content(&s.state.base, s.head)
    }) {
        return Ok(None);
    }
    let targets: BTreeMap<_, _> = sides
        .iter()
        .map(|s| (s.head.entry_id.as_str(), s))
        .collect();
    let planner = component
        .planner(|state| {
            let side = targets
                .get(state.entry_id.as_str())
                .ok_or(sync_core::Error::Invariant)?;
            let view = observation::view(state, Some(side.head))
                .map_err(|_| sync_core::Error::Invariant)?;
            Ok((
                observation::entry_id(side.revision.entry_id),
                view.observation(Default::default())?,
            ))
        })
        .map_err(|_| H::invalid("Invalid rotation observation"))?;
    let rotation = planner
        .rotation(sides.len(), cost)
        .map_err(|_| H::invalid("Incomplete rotation plan"))?;
    let plan = if sides[0].journaled() {
        rotation
            .restore()
            .map_err(|_| H::invalid("Invalid rotation journal"))?
    } else {
        rotation
    };
    Ok(Some(Box::new(plan)))
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    async fn cycle_owners<'s>(
        &self,
        sides: &'s [Side<'_>],
    ) -> Result<Option<Component<&'s StateRow>>, H::Error> {
        for f in sides {
            self.admit(f.source, Direction::Download).await?;
            let writes = self.host.writes(f.source);
            if !writes.remove
                || !writes.rename
                || self.coordinator.recovery_pending(&f.state.entry_id)
            {
                return Ok(None);
            }
        }
        // Both before and after a journaled rotation, each row must have
        // exactly its own local and remote names in the locked component.
        self.owned_component(sides.iter().map(|s| &s.state)).await
    }

    async fn finish_side(&self, side: Side<'_>, finish: Finish) -> Result<PushWrite, H::Error> {
        // The rotation moved verified old bytes, not the newer payload.
        // Keep the authenticated head ahead of its base until the normal
        // installer verifies the replacement at the new local name.
        if finish == Finish::AwaitPayload {
            let mut next: StateInput = side.state.clone().into();
            let local = next.local.as_mut().unwrap();
            local.path.clone_from(&side.head.path);
            local.local_mtime = None;
            return Ok(PushWrite::observed(Some(side.state), next, false));
        }
        let mut next = if finish == Finish::ReconcileEdit {
            side.state.clone().into()
        } else {
            installed(side.head.clone())
        };
        if matches!(finish, Finish::CarryEdit | Finish::ReconcileEdit) {
            self.draft_edit(
                &mut next,
                side.revision.entry_id,
                side.head.path.as_deref().unwrap(),
                FileDigest {
                    length: side.length,
                    sha256: crate::execution::mutation::parse_digest(&side.hash)
                        .map_err(H::invalid)?,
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
    async fn exchange_steps(&self, sides: &[Side<'_>]) -> Result<Option<Vec<Step>>, H::Error> {
        let mut observed = Vec::with_capacity(sides.len());
        for side in sides {
            if !self.host.writer().exists(side.source).await? {
                observed.push(None);
                continue;
            }
            if !self.host.fits_verification(side.source).await? {
                self.pull_state(&side.state, || Observation::ExchangeUnavailable);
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
        let journaled = sides[0].journaled();
        let steps = Planner::exchange(&hashes, &observed, journaled);
        if self.coordinator.trace().enabled() {
            crate::transfer::v3::evidence::pull::exchange::record(
                &hashes,
                &observed,
                journaled,
                steps.as_deref(),
                |i, e| {
                    self.pull_state(&sides[i].state, || e);
                },
            );
        }
        Ok(steps)
    }

    async fn exchange(
        &self,
        mut sides: Vec<Side<'_>>,
        plan: Option<Box<Rotation>>,
    ) -> Result<bool, H::Error> {
        let Some(steps) = self.exchange_steps(&sides).await? else {
            return Ok(false);
        };
        if !sides[0].journaled() {
            let writes = sides
                .iter_mut()
                .map(|side| side.journal(self.vault))
                .collect::<Option<Vec<_>>>()
                .ok_or_else(|| H::invalid("Invalid rotation preimage"))?;
            self.commit_moves(writes).await?;
        }
        let issued = plan.map(|plan| Box::new(plan.persisted()));
        if !self.move_files(&sides, steps).await? {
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
        if self.cycle_owners(&sides).await?.is_none() {
            return Ok(false);
        }
        let follow_up = if let Some(issued) = issued {
            let mut verified = BTreeMap::new();
            for side in &sides {
                let target = side
                    .head
                    .path
                    .as_deref()
                    .ok_or_else(|| H::invalid("Missing rotation path"))?;
                verified.insert(
                    observation::entry_id(side.revision.entry_id),
                    observation::file(target, &side.hash).map_err(H::invalid)?,
                );
            }
            Some(
                issued
                    .verified(&verified)
                    .map_err(|_| H::invalid("Incomplete rotation verification"))?,
            )
        } else {
            None
        };
        let mut writes = Vec::with_capacity(sides.len());
        for side in sides {
            self.admit(side.source, Direction::Download).await?;
            let carry = follow_up.as_ref().map_or_else(
                || Some(&side.hash) != side.head.hash.as_ref(),
                |edits| edits.contains(&observation::entry_id(side.revision.entry_id)),
            );
            let finish = Finish::verified(
                revision::same_content(&side.state.base, side.head),
                side.state.dirty.is_some(),
                carry,
            );
            writes.push(self.finish_side(side, finish).await?);
        }
        self.commit_moves(writes).await?;
        Ok(true)
    }

    async fn move_files(&self, sides: &[Side<'_>], steps: Vec<Step>) -> Result<bool, H::Error> {
        if !steps.is_empty() && self.cycle_owners(sides).await?.is_none() {
            return Ok(false);
        }
        for step in steps {
            let (from, to) = match step {
                Step::Capture => (0, 0),
                Step::Move { from, to } | Step::Restore { captured: from, to } => (from, to),
            };
            let file = &sides[from];
            #[cfg(feature = "test-support")]
            self.host.planned_file(
                observation::entry_id(file.revision.entry_id),
                crate::driver::trace::Project::project(step),
            );
            self.pull_state(&file.state, || {
                Observation::Plan(crate::driver::trace::Project::project(step))
            });
            let target = &sides[to];
            self.admit(target.source, Direction::Download).await?;
            if from != to {
                self.admit(file.source, Direction::Download).await?;
            }
            let moved = self
                .stage(ResourceStage::ReadAndHash, async {
                    if self.coordinator.recovery_pending(&file.state.entry_id)
                        || self.coordinator.recovery_pending(&target.state.entry_id)
                    {
                        return Ok(false);
                    }
                    let method = match step {
                        Step::Capture => Method::Capture,
                        Step::Restore { .. } => Method::Restore,
                        Step::Move { .. } => Method::Move,
                    };
                    let write = self.writing(
                        &file.state,
                        file.source,
                        method,
                        (step != Step::Capture).then_some(target.source),
                    );
                    write.verified(match step {
                        Step::Restore { .. } => {
                            self.host
                                .restore_capture(target.source, &file.hash, file.revision)
                                .await
                        }
                        Step::Move { .. } | Step::Capture => {
                            let destination = (step != Step::Capture).then_some(target.source);
                            self.host
                                .move_checked(file.source, destination, &file.hash, file.revision)
                                .await
                        }
                    })
                })
                .await?;
            if !moved {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

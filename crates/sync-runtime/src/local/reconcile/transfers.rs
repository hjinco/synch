//! Observe transfer journals without invalidating outstanding writes.
//! Discard read-ahead after host lookups that can change the snapshot.
use super::*;
use crate::{
    execution::{
        coordinator::Watch,
        mutation::{self, Writer},
    },
    local::{self, events::Events},
};
use sync_core::scan::transfer::{self, Action, Protection, Setting, Side};
use sync_vault_store::{Row, StateRow, read};

impl Entry {
    pub(super) fn baseline(&self, trace: &sync_trace::Scope, protected: bool) {
        use sync_trace::evidence::{Local, Subject};
        let path = self
            .local
            .as_ref()
            .and_then(|row| row.path.as_deref())
            .or_else(|| self.remote.as_ref()?.path.as_deref());
        trace.local(
            Subject {
                path,
                ..Subject::file(&self.entry_id)
            },
            Local::Baseline {
                local: self.local.is_some(),
                remote: self.remote.is_some(),
                dirty: self.dirty.is_some(),
                blocked: None,
                view: if protected {
                    sync_trace::evidence::View::BeforeProtection
                } else {
                    sync_trace::evidence::View::Scan
                },
            },
        );
    }

    fn has_v3(&self) -> bool {
        self.base_is_v3
            || self.remote.as_ref().is_some_and(|r| r.v3.is_some())
            || self.local.as_ref().is_some_and(|r| r.v3.is_some())
            || self.dirty.as_ref().is_some_and(|r| r.v3.is_some())
    }

    // A legacy deletion may decrypt a rename and a canceled setting may
    // read a restore candidate. Both host calls invalidate our read-ahead.
    fn may_await_transfer(&self, protect_legacy: bool) -> bool {
        match &self.dirty {
            Some(p) => protect_legacy && p.v3.is_none() && p.op == sync_content::Operation::Delete,
            None => {
                self.local.as_ref().is_some_and(|l| l.deleted)
                    && self
                        .remote
                        .as_ref()
                        .is_some_and(|r| !r.deleted && r.path.is_some())
            }
        }
    }

    fn projection(&self) -> transfer::Entry {
        let side = |row: Option<&Row>| match row {
            None => Side::Missing,
            Some(row) if row.deleted => Side::Deleted,
            Some(_) => Side::Live,
        };
        transfer::Entry {
            local: side(self.local.as_ref()),
            remote: side(self.remote.as_ref()),
            pending: match self.dirty.as_ref() {
                None => transfer::Pending::None,
                Some(p) if p.v3.is_none() => transfer::Pending::Legacy,
                Some(_) => transfer::Pending::Block,
            },
            has_blocks: self.has_v3(),
            block_base: self.base_is_v3,
        }
    }

    fn needs_transfer_state(&self, protect_legacy: bool, watch: &Watch) -> bool {
        self.dirty.is_some()
            && self.projection().needs_state(
                protect_legacy,
                protect_legacy && watch.recovery_pending(&self.entry_id),
            )
    }

    fn installed(&self) -> bool {
        self.base_is_v3
            && self.dirty.is_none()
            && self
                .local
                .as_ref()
                .zip(self.remote.as_ref())
                .is_some_and(|(l, r)| {
                    l.v3.as_ref()
                        .is_some_and(|v| v.uses_key(crate::VAULT_KEY_VERSION))
                        && l.v3 == r.v3
                        && l.path == r.path
                        && l.hash == r.hash
                })
    }
}

// Keep the store's vector in place. StateRow contains up to four complete
// revisions, and moving an entire batch again is costly on Wasm.
#[derive(Default)]
struct TransferChecks {
    indices: Vec<usize>,
    states: Vec<Option<StateRow>>,
    next: usize,
}

impl TransferChecks {
    async fn state<S: Scan>(
        &mut self,
        io: &S,
        watch: &Watch,
        entries: &[Entry],
        index: usize,
        protect_legacy: bool,
    ) -> Result<Option<&StateRow>, S::Error> {
        // A protocol or recovery change can change the next required index.
        // Limit both the search distance for sparse edits and full rows in memory.
        if self.indices.get(self.next) != Some(&index) {
            *self = Self::default();
            let mut ids = Vec::new();
            for (offset, e) in entries[index..].iter().take(BATCH).enumerate() {
                if e.needs_transfer_state(protect_legacy, watch) {
                    self.indices.push(index + offset);
                    ids.push(e.entry_id.as_str());
                }
                // Stopping at the first possible await avoids re-reading a
                // window of up to 128 rows for every consecutive deletion.
                if ids.len() == 128 || e.may_await_transfer(protect_legacy) {
                    break;
                }
            }
            self.states = io.local().query(read::States(&ids)).await?;
        }
        let state = self
            .states
            .get(self.next)
            .ok_or_else(|| S::Local::invalid("Missing transfer state result"))?;
        self.next += 1;
        Ok(state.as_ref())
    }
}

// Keep transfer journals out of legacy missing-file, exclusion and rename
// handling. A completed installation can be scanned like any other file.
// Read the complete snapshot only for protected pending rows: the compact native
// listing intentionally omits the internal never-dispatched marker.
pub(super) async fn protect_transfers<S: Scan>(
    io: &S,
    watch: &Watch,
    mut entries: Entries,
    files: &mut owners::Files,
    rules: &impl ScanRules<S::Error>,
    changes: &mut Changes,
) -> Result<(Entries, owners::DispatchedMoves, bool), S::Error> {
    let mut holds = Holds::default();
    let mut kept = 0;
    let mut checks = TransferChecks::default();
    for i in 0..entries.len() {
        let protect_legacy = io.local().protect_legacy();
        let pending = if entries[i].needs_transfer_state(protect_legacy, watch) {
            checks.state(io, watch, &entries, i, protect_legacy).await?
        } else {
            None
        };
        let e = &entries[i];

        let queued = pending
            .and_then(|s| s.dirty.as_ref())
            .is_some_and(|p| p.queued_v2());
        let protection = e.projection().protection(
            protect_legacy,
            protect_legacy && watch.recovery_pending(&e.entry_id),
            queued,
            e.installed(),
        );
        // Ordinary rows are captured by the existing batched selection pass.
        if protection != Protection::Scan && watch.coordinator().trace().enabled() {
            e.baseline(watch.coordinator().trace(), true);
        }
        match protection {
            Protection::HideLegacy => {
                // A save or disappearance cannot tell us if a previous commit
                // succeeded. The upgrade path checks the live bytes under lock.
                if let Some(p) = e
                    .dirty
                    .as_ref()
                    .filter(|p| p.v3.is_none() && p.op == sync_content::Operation::Delete)
                {
                    // A v2 delete may have been sealed after an unsent rename.
                    // Do not reuse prefetched states across a separate host await.
                    checks = TransferChecks::default();
                    files.remove(&local::Paths::decrypt(io.local(), p).await?);
                }
                for path in e
                    .local
                    .iter()
                    .chain(&e.remote)
                    .filter_map(|r| r.path.as_deref())
                {
                    files.remove(path);
                }
                continue;
            }

            Protection::ReleaseTombstone => continue,
            Protection::InvalidLocal => return Err(S::Local::invalid("Unresolved local v3 file")),
            Protection::Scan => {}
            Protection::Inspect => {
                // A canceled settings deletion leaves a local tombstone.
                // Rebuild its restore candidate across process restarts.
                let setting = if let Some(path) = e
                    .remote
                    .as_ref()
                    .filter(|r| !r.deleted)
                    .and_then(|r| r.path.as_deref())
                    && e.local.as_ref().is_some_and(|l| l.deleted)
                    && rules.managed_config(path)?
                {
                    Some(path)
                } else {
                    None
                };
                let restored;
                let pending = if setting.is_some() && e.dirty.is_none() {
                    checks = TransferChecks::default();
                    restored = io.local().query(read::state(e.entry_id.clone())).await?;
                    restored.as_ref()
                } else {
                    pending
                };
                // A pending deletion owns only the server name after a
                // different published file is moved here. Keep its listing
                // available even when the host has no lookup by path.
                let deletion;
                let pending = if let Some(state) = pending
                    && let Some(path) = state.base.path.as_deref()
                    && files.contains(path)
                    && state.deleting_v3_path(path, crate::VAULT_KEY_VERSION)
                {
                    let current = io.local().local_at(path).await?;
                    let replaced = current.is_some_and(|row| {
                        row.entry_id != state.entry_id && row.live_path() == Some(path)
                    });
                    deletion = state.clone();
                    checks = TransferChecks::default();
                    if replaced {
                        continue;
                    }
                    Some(&deletion)
                } else {
                    pending
                };

                let editable = pending.filter(|s| s.editable_v3(crate::VAULT_KEY_VERSION));
                let setting = match (setting, editable) {
                    (Some(_), Some(row)) if row.dirty.is_none() => Setting::CancelledDelete,
                    (Some(path), Some(_)) if !rules.included(path)? => Setting::ExcludedDelete,
                    _ => Setting::Ordinary,
                };
                let deleted = e.local.as_ref().is_some_and(|r| r.deleted);
                let present = deleted
                    && e.remote
                        .as_ref()
                        .and_then(|r| r.path.as_deref())
                        .is_some_and(|p| files.contains(p));
                match transfer::inspect(editable.is_some(), setting, deleted, present) {
                    Action::CancelConfigDelete => {
                        changes.cancel_config_delete(editable.unwrap());
                        continue;
                    }
                    Action::RestoreConfig => {
                        changes.cancel_delete(e);
                        continue;
                    }
                    Action::KeepDelete => continue,
                    Action::Reappeared | Action::ScanDraft => {
                        // Only the compact scan view is changed. The durable
                        // journal remains protected by the conditional write.
                        let entry = &mut Rc::make_mut(&mut entries)[i];
                        if deleted {
                            entry.local = None;
                        }
                        entry.dirty = None;
                    }
                    Action::Hold => {
                        hold(io.local().now(), watch, e, pending, files, &mut holds);
                        continue;
                    }
                }
            }
        }
        keep(&mut entries, i, &mut kept);
    }
    trim(&mut entries, kept);
    let Holds {
        held,
        missing,
        possible_rename,
        ..
    } = holds;
    if !held.is_empty() {
        // An earlier name of a held move can already belong to another
        // live file. Keep that file visible even on hosts without lookup.
        let mut hidden = HashSet::new();
        Rc::make_mut(&mut entries).retain(|e| {
            if !held.contains(&e.entry_id) {
                return true;
            }
            hidden.extend(
                e.local
                    .iter()
                    .chain(&e.remote)
                    .filter_map(|r| r.live_path().map(str::to_owned)),
            );
            false
        });
        for entry in entries.iter() {
            if let Some(path) = entry.local.as_ref().and_then(Row::live_path) {
                hidden.remove(path);
            }
        }
        for path in hidden {
            files.remove(&path);
        }
    }
    Ok((entries, missing, possible_rename))
}

#[derive(Default)]
struct Holds {
    missing: owners::DispatchedMoves,
    held: HashSet<String>,
    possible_rename: bool,
}

fn hold(
    now: f64,
    watch: &Watch,
    e: &Entry,
    pending: Option<&StateRow>,
    files: &mut owners::Files,
    holds: &mut Holds,
) {
    // An unconfirmed rename can have a replacement at
    // either the local name or the last published name.
    let local = e.local.as_ref().and_then(Row::live_path);
    let remote = e.remote.as_ref().and_then(Row::live_path);
    for path in local.into_iter().chain(remote.filter(|_| remote != local)) {
        if files.contains(path) {
            holds
                .held
                .extend(watch.wait_for_occupant(&e.entry_id, path));
        }
    }
    if let Some(local) = &e.local
        && let (Some(path), Some(hash)) = (local.live_path(), local.hash.as_deref())
        && files.contains(path)
        && watch.deleted_move(&e.entry_id, path, hash)
    {
        // A dropped watcher may have moved another file
        // here. Reconcile both names after the receipt.
        holds.possible_rename = true;
    }
    let displacing = pending.and_then(StateRow::pending_displacement_path);
    if let Some(path) = &displacing {
        // A hidden destination may be someone else's move.
        // Wait for the journal to release it before treating
        // missing files elsewhere as deletions.
        holds.possible_rename |= files.remove(path);
    } else if let Some(state) = pending
        && state
            .remote
            .as_ref()
            .is_some_and(|r| r.revision > state.base.revision)
        && let Some(path) = state.conflict_path()
    {
        files.remove(&path);
    }
    if let Some(state) = pending
        && let Some(edit) = &state.dirty
        && let Some(path) = state.local.as_ref().and_then(Row::live_path)
        && transfer::track_move(
            edit.queued_block(),
            displacing.is_some(),
            !files.contains(path) || watch.has_moves(),
            || mutation::receipt_valid(edit.created_at, now),
        )
    {
        holds.missing.track(state, path, watch, files);
    }
    for path in e
        .local
        .iter()
        .chain(e.remote.iter().filter(|r| !r.deleted))
        .filter_map(|r| r.path.as_deref())
    {
        holds.possible_rename |= files.remove(path) && displacing.is_some();
    }
}

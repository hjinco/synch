//! Passive checks for local edits, including the interval between a scan
//! releasing its ticket and a queued watcher running. No transfer or rescan.
use super::*;
use std::collections::BTreeSet;
use sync_runtime::Operation;
use sync_simulation_host::digest;
use sync_vault_store::{Record, Status};

#[derive(Debug, PartialEq)]
struct LocalFile {
    id: String,
    hash: String,
    mtime: Option<f64>,
    size: Option<f64>,
    pending: bool,
}

#[derive(Debug, Default, PartialEq)]
pub struct LocalSnapshot {
    files: BTreeMap<String, LocalFile>,
    deletes: BTreeSet<String>,
}

impl LocalSnapshot {
    // This observation is for a local scan without a simultaneous transfer.
    // An in-flight upload or install can have a separate journal and owner.
    pub(super) fn read(device: &Device) -> Result<Self> {
        Self::from_records(device.store.checked_records()?)
    }

    pub(super) fn from_records(records: Vec<Record>) -> Result<Self> {
        let mut snapshot = Self::default();
        let mut ids = BTreeSet::new();
        for row in records {
            let id = row.entry_id.clone();
            if !ids.insert(id.clone()) {
                return Err(format!("duplicate local identity {id}").into());
            }
            row.validate_v3()?;
            if row.dirty != row.has_pending()
                || row.dirty
                    && (row.pending_status != Some(Status::Pending)
                        || row.pending_base_revision != Some(row.base_revision)
                        || (row.pending_op == Some(Operation::Delete)) != row.local_deleted
                        || row.pending_hash != row.local_hash)
            {
                return Err(format!("inconsistent pending edit for {id}").into());
            }
            if !row.local_known || row.local_deleted {
                if row.local_path_key.is_some() || row.dirty && !row.local_known {
                    return Err(format!("invalid deleted owner {id}").into());
                }
                if row.dirty {
                    snapshot.deletes.insert(id);
                }
                continue;
            }
            let path = row.local_path.ok_or("missing local path")?;
            if row.local_path_key.as_ref() != Some(&path) {
                return Err(format!("wrong local path key for {path}").into());
            }
            if !row.dirty
                && (row.base_path.as_ref() != Some(&path) || row.local_hash != row.base_hash)
            {
                return Err(format!("unrecorded local change at {path}").into());
            }
            let file = LocalFile {
                id,
                hash: row.local_hash.ok_or("missing local digest")?,
                mtime: row.local_mtime,
                size: row.local_size,
                pending: row.dirty,
            };
            if snapshot.files.insert(path.clone(), file).is_some() {
                return Err(format!("duplicate local owner for {path}").into());
            }
        }
        Ok(snapshot)
    }

    pub(super) fn check_duplicate(&self, next: &Self) -> Result<()> {
        if self != next {
            return Err("duplicate watcher changed local ownership or pending edits".into());
        }
        Ok(())
    }

    /// Pending removal IDs have no live local path.
    pub fn deletes(&self) -> &BTreeSet<String> {
        &self.deletes
    }

    pub fn upserts(&self) -> impl Iterator<Item = &str> {
        self.files
            .iter()
            .filter(|(_, file)| file.pending)
            .map(|(path, _)| path.as_str())
    }

    /// Check the complete local index, not the working copy or server.
    pub fn expect_files(&self, expected: &[(&str, &[u8])]) -> Result<BTreeMap<String, String>> {
        let mut ids = BTreeMap::new();
        for &(path, bytes) in expected {
            let file = self
                .files
                .get(path)
                .ok_or_else(|| format!("untracked local file {path}"))?;
            if file.hash != digest(bytes) || file.size.is_some_and(|n| n != bytes.len() as f64) {
                return Err(format!("wrong local contents at {path}").into());
            }
            if ids.insert(path.to_owned(), file.id.clone()).is_some() {
                return Err(format!("duplicate expected file {path}").into());
            }
        }
        if let Some(path) = self.files.keys().find(|path| !ids.contains_key(*path)) {
            return Err(format!("unexpected local file {path}").into());
        }
        Ok(ids)
    }
}

// Keep the hash with the stat from the same immutable version. A scan
// racing a save can legitimately have either version, never a mix.
pub(super) struct Disk<'a> {
    device: &'a Device,
    files: BTreeMap<String, (String, sync_vault_store::Stat)>,
}

impl<'a> Disk<'a> {
    pub(super) fn read(device: &'a Device) -> Self {
        Self {
            device,
            files: device
                .vault
                .files
                .borrow()
                .iter()
                .filter(|(path, _)| device.included(path))
                .map(|(path, file)| (path.clone(), (digest(&file.bytes), file.stat())))
                .collect(),
        }
    }

    pub(super) fn deferred(&self, path: &str) -> bool {
        self.files
            .get(path)
            .is_some_and(|(hash, _)| self.device.awaiting_scan(path, hash))
    }

    // A multi-batch scan can stop before touching the rest of the vault.
    // Validate the updated rows against the disk *before* injecting the edit.
    pub(super) fn check_batch(&self, old: &LocalSnapshot, current: &LocalSnapshot) -> Result<()> {
        for (path, file) in &current.files {
            if old.files.get(path) != Some(file) {
                self.check_path(current, path)?;
            }
        }
        Ok(())
    }

    pub(super) fn check_path(&self, state: &LocalSnapshot, path: &str) -> Result<()> {
        // Excluded drafts remain in the index until re-inclusion.
        if !self.device.included(path) {
            return Ok(());
        }
        if let Some((hash, stat)) = self.files.get(path) {
            let file = state
                .files
                .get(path)
                .ok_or_else(|| format!("untracked disk file {path}"))?;
            if &file.hash != hash || file.mtime != Some(stat.mtime) || file.size != Some(stat.size)
            {
                return Err(format!("local digest or stat disagrees with disk at {path}").into());
            }
        } else if state.files.contains_key(path) {
            return Err(format!("tracked file missing from disk at {path}").into());
        }
        Ok(())
    }

    pub(super) fn check(&self, state: &LocalSnapshot) -> Result<()> {
        for path in self.files.keys() {
            self.check_path(state, path)?;
        }
        for path in state
            .files
            .keys()
            .filter(|path| !self.files.contains_key(*path))
        {
            self.check_path(state, path)?;
        }
        Ok(())
    }
}

impl World {
    /// After scanning, require exact cached stats for all selected paths.
    /// Use local_snapshot for an unsampled replica or an interrupted batch.
    pub fn expect_local(
        &self,
        peer: usize,
        expected: &[(&str, &[u8])],
    ) -> Result<BTreeMap<String, String>> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        let state = LocalSnapshot::read(device)?;
        Disk::read(device).check(&state)?;
        state.expect_files(expected)
    }

    /// Disk may have advanced beyond this index (missed watcher or cancellation).
    pub fn local_snapshot(&self, peer: usize) -> Result<LocalSnapshot> {
        LocalSnapshot::read(self.devices.get(peer).ok_or("unknown peer")?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_local_index_rejects_duplicate_ownership_and_lost_mutations() -> Result<()> {
        let world = World::pair()?;
        world.seed(&[("one.md", b"first"), ("two.md", b"second")])?;
        world.write(0, "one.md", b"later")?;
        let records = world.devices[0].store.checked_records()?;
        let check = |change: fn(&mut Record, &Record)| {
            let mut rows = records.clone();
            let (a, b) = rows.split_at_mut(1);
            assert!(a[0].dirty);
            change(&mut a[0], &b[0]);
            assert!(LocalSnapshot::from_records(rows).is_err());
        };
        check(|a, b| a.entry_id.clone_from(&b.entry_id));
        check(|a, b| {
            a.local_path.clone_from(&b.local_path);
            a.local_path_key.clone_from(&b.local_path_key);
        });
        check(|a, _| a.pending_mutation_id = None);
        check(|a, _| a.pending_hash = Some(digest(b"first")));
        check(|a, _| a.dirty = false);
        check(|a, _| a.pending_base_revision = Some(0));
        Ok(())
    }

    #[test]
    fn a_later_scan_cannot_repair_an_earlier_observation() -> Result<()> {
        let world = World::pair()?;
        world.seed(&[("a.md", b"first")])?;
        world.scan(0)?;
        let before = Disk::read(&world.devices[0]);
        let early = world.local_snapshot(0)?;
        let writes = world.writes();
        world.write_unnoticed(0, "a.md", b"other");
        let after = Disk::read(&world.devices[0]);
        assert!(world.expect_local(0, &[("a.md", b"other")]).is_err());
        assert_eq!(early, world.local_snapshot(0)?);
        world.scan(0)?;
        let mut late = world.local_snapshot(0)?;
        assert!(early.expect_files(&[("a.md", b"other")]).is_err());
        assert!(
            late.expect_files(&[("a.md", b"other"), ("a.md", b"other")])
                .is_err()
        );
        late.files.get_mut("a.md").unwrap().mtime = early.files["a.md"].mtime;
        assert!(after.check_batch(&early, &late).is_err());
        assert!(before.check(&late).is_err());
        assert!(after.check(&late).is_err());
        assert_eq!(world.writes(), writes);
        Ok(())
    }

    #[test]
    fn a_refresh_must_persist_both_stat_fields_even_when_the_digest_matches() -> Result<()> {
        let world = World::pair()?;
        world.seed(&[("a.md", b"unchanged")])?;
        world.scan(0)?;
        let old = world.local_snapshot(0)?;
        world.write_unnoticed(0, "a.md", b"unchanged");
        let disk = Disk::read(&world.devices[0]);
        world.scan(0)?;
        for field in ["mtime", "size"] {
            let mut refreshed = world.local_snapshot(0)?;
            disk.check(&refreshed)?;
            let file = refreshed.files.get_mut("a.md").unwrap();
            if field == "mtime" {
                file.mtime = None;
            } else {
                file.size = None;
            }
            // A partial transaction may leave an untouched row unsampled.
            disk.check_batch(&refreshed, &refreshed)?;
            assert!(disk.check_batch(&old, &refreshed).is_err());
            assert!(disk.check(&refreshed).is_err());
        }
        Ok(())
    }

    #[test]
    fn a_duplicate_cannot_hide_an_identity_swap_between_equal_files() -> Result<()> {
        let world = World::pair()?;
        world.seed(&[("one.md", b"x"), ("two.md", b"x")])?;
        world.scan(0)?;
        let mut first = world.local_snapshot(0)?;
        let second = world.local_snapshot(0)?;
        let mut one = first.files.remove("one.md").unwrap();
        std::mem::swap(&mut one.id, &mut first.files.get_mut("two.md").unwrap().id);
        first.files.insert("one.md".into(), one);
        Disk::read(&world.devices[0]).check(&first)?;
        assert!(first.check_duplicate(&second).is_err());
        Ok(())
    }
}

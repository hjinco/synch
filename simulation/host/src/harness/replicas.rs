//! User-driven scenarios keep synchronization and observation separate.
//! A check must see a lagging peer before any extra sync can repair it.
use super::*;

type Identities = BTreeMap<String, String>;

impl World {
    /// Two independent devices. Edits stay local until the test requests sync.
    pub fn pair() -> Result<Self> {
        Self::new(2, |ready| ready[0])
    }

    /// Publish a starting vault in the given order and verify every device.
    pub fn seed(&self, files: &[(&str, &[u8])]) -> Result<Identities> {
        let expected = expected_files(files)?;
        for &(path, bytes) in files {
            self.write(0, path, bytes)?;
        }
        self.push(0)?;
        self.pull_all()?;
        self.expect_snapshot(&expected)
    }

    /// Scan and sync only this device, leaving the others disconnected.
    pub fn sync_once(&self, peer: usize) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(device.transfer(Request::SyncOnce))
    }

    /// Hold a push immediately before sending the commit while another peer saves.
    pub fn during_commit<T>(&self, sender: usize, action: impl Future<Output = T>) -> Result<T> {
        let device = self.devices.get(sender).ok_or("unknown sender")?;
        self.clock.run(async {
            let mut push = std::pin::pin!(device.transfer(Request::SyncOnce));
            device.until(Boundary::Commit, push.as_mut()).await?;
            let outcome = action.await;
            push.await?;
            Ok(outcome)
        })
    }

    /// Install the application watcher before delivering any online edits.
    pub fn start_watching(&self) -> Result<()> {
        for device in &self.devices {
            // Seeding may have left a transfer-only connection open.
            device.session.engine.stop_auto_sync(device, true)?;
        }
        for peer in 0..self.devices.len() {
            self.online(peer, Request::StartWatching)?;
        }
        Ok(())
    }

    /// A connected save delivers a watcher notification only for queued work.
    pub fn write_online(&self, peer: usize, path: &str, bytes: &[u8]) -> Result<()> {
        if self.write_observed(peer, path, bytes.to_vec())? {
            self.online(peer, Request::LocalChange)?;
        }
        Ok(())
    }

    /// Simulate a disk edit whose watcher notification never arrived.
    pub fn write_unnoticed(&self, peer: usize, path: &str, bytes: &[u8]) {
        self.devices[peer].vault.put(path, bytes.to_vec());
    }

    pub fn manual_sync(&self, peer: usize) -> Result<()> {
        self.online(peer, Request::ManualSync)
    }

    // The simulated server has no socket. Deliver a cursor event to the other
    // connected peers only after a new commit, never in response to a check.
    fn online(&self, peer: usize, request: Request) -> Result<()> {
        let before = self.cursor();
        self.clock.run(self.devices[peer].transfer(request))?;
        if self.cursor() > before {
            let listeners = self.devices.iter().enumerate().filter(|(i, device)| {
                *i != peer && device.session.engine.active_protocol().is_some()
            });
            self.clock.run(try_join_all(
                listeners.map(|(_, device)| device.transfer(Request::CursorChanged)),
            ))?;
        }
        Ok(())
    }

    /// Publish one offline editor's work before the other sees the update.
    /// Keep the number of syncs explicit for tests of conflict resolution.
    pub fn sync_in_order(&self, first: usize, second: usize) -> Result<()> {
        self.sync_sequence(&[first, second])
    }

    /// Offline participants publish one at a time. Validate the entire sequence
    /// before pushing anything. Remaining listeners only receive the final pull.
    pub fn sync_sequence(&self, order: &[usize]) -> Result<()> {
        let mut seen = std::collections::HashSet::new();
        if order.len() < 2
            || order
                .iter()
                .any(|&i| i >= self.devices.len() || !seen.insert(i))
        {
            return Err("sync order requires distinct devices in this world".into());
        }
        for &peer in order {
            self.sync_once(peer)?;
        }
        self.pull_all()
    }

    /// Start the same manual command on each peer before waiting for any
    /// one editor to finish. Earlier devices may need a final catch-up pull.
    pub fn sync_together(&self) -> Result<()> {
        self.clock.run(try_join_all(
            self.devices.iter().map(|d| d.transfer(Request::SyncOnce)),
        ))?;
        self.pull_all()
    }

    /// Heal all devices. A pull can queue a conflict copy or free a name
    /// for a deferred installation without advancing the remote cursor.
    pub fn converge(&self) -> Result<Identities> {
        for _ in 0..=self.devices.len() + 2 {
            let before = self.writes();
            self.pull_all()?;
            self.push_all()?;
            if self.writes() == before && self.cursors_aligned() {
                return self.expect_snapshot(&self.files(0));
            }
        }
        Err("sync did not settle after healing".into())
    }

    /// Read-only. Require the exact paths and bytes, with matching identities,
    /// current cursors and no unfinished local work on every device.
    pub fn expect_files(&self, files: &[(&str, &[u8])]) -> Result<Identities> {
        self.expect_snapshot(&expected_files(files)?)
    }

    /// The map form of `expect_files` for generated vaults.
    pub fn expect_snapshot(&self, files: &BTreeMap<String, Vec<u8>>) -> Result<Identities> {
        let ids = self.check_files(0, files)?;
        for peer in 1..self.devices.len() {
            if self.check_files(peer, files)? != ids {
                return Err(format!("peer {peer} has different file identities").into());
            }
        }
        Ok(ids)
    }

    fn check_files(&self, peer: usize, expected: &BTreeMap<String, Vec<u8>>) -> Result<Identities> {
        let actual = self.files(peer);
        for (path, bytes) in expected {
            match actual.get(path) {
                None => return Err(format!("peer {peer} missing file {path}").into()),
                Some(found) if found != bytes => {
                    return Err(format!(
                        "peer {peer} wrong file contents at {path}, expected {} ({} bytes), got {} ({} bytes)",
                        crate::digest(bytes),
                        bytes.len(),
                        crate::digest(found),
                        found.len()
                    )
                    .into());
                }
                _ => {}
            }
        }
        if let Some(path) = actual.keys().find(|path| !expected.contains_key(*path)) {
            return Err(format!("peer {peer} unexpected file {path}").into());
        }
        self.verify_store(peer)
    }

    /// Run this active check only after checking the expected files passively.
    /// Join a new replica with no local history, then rescan and sync each.
    /// Even a redundant upload or commit is a failure.
    pub fn expect_stable(&mut self) -> Result<Identities> {
        let files = self.files(0);
        let ids = self.expect_snapshot(&files)?;
        let before = self.writes();
        let fresh = self.join()?;
        self.sync_once(fresh)?;
        if self.check_files(fresh, &files)? != ids || self.writes() != before {
            return Err("fresh replica changed identities or wrote to the server".into());
        }
        for peer in 0..=fresh {
            self.sync_once(peer)?;
            if self.check_files(peer, &files)? != ids || self.writes() != before {
                return Err(format!("peer {peer} rescan not stable").into());
            }
        }
        Ok(ids)
    }
}

fn expected_files(entries: &[(&str, &[u8])]) -> Result<BTreeMap<String, Vec<u8>>> {
    let mut files = BTreeMap::new();
    for &(path, bytes) in entries {
        if files.insert(path.to_owned(), bytes.to_vec()).is_some() {
            return Err(format!("duplicate expected file {path}").into());
        }
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scenario_needs_an_initial_device() {
        assert!(World::new(0, |ready| ready[0]).is_err());
    }

    #[test]
    fn the_watcher_and_manual_scan_keep_excluded_files_local() -> Result<()> {
        let world = World::pair()?;
        world.seed(&[])?;
        world.start_watching()?;
        let before = world.writes();
        for path in [".private/secret.md", "file.bin", ".obsidian/app.json"] {
            world.write_online(0, path, b"private")?;
            assert_eq!(world.writes(), before);
            world.manual_sync(0)?;
            assert_eq!(world.writes(), before);
            assert_eq!(world.files(0)[path], b"private");
            assert!(world.files(1).is_empty());
        }
        world.write_online(0, "public.md", b"shared")?;
        assert_eq!(world.files(1).len(), 1);
        assert_eq!(world.files(1)["public.md"], b"shared");
        Ok(())
    }

    #[test]
    fn a_reopened_watcher_scans_offline_edits_and_publishes_later_saves() -> Result<()> {
        for writer in [0, 1] {
            let mut world = World::pair()?;
            let ids = world.seed(&[("note.md", b"before")])?;
            let before = world.cursor();
            world.write_unnoticed(writer, "note.md", b"offline");
            world.reopen(writer)?;
            world.start_watching()?;
            assert_eq!(world.expect_files(&[("note.md", b"offline")])?, ids);
            world.write_online(writer, "note.md", b"online")?;
            assert_eq!(world.expect_files(&[("note.md", b"online")])?, ids);
            assert_eq!(world.cursor(), before + 2);
            world.expect_stable()?;
        }
        Ok(())
    }

    #[test]
    fn stopping_before_the_debounce_preserves_the_draft_for_reopen() -> Result<()> {
        let mut world = World::pair()?;
        let ids = world.seed(&[("note.md", b"before")])?;
        world.start_watching()?;
        let before = world.writes();
        world.write(0, "note.md", b"draft")?;
        let device = &world.devices[0];
        world
            .clock
            .run(device.session.engine.stop_watching(device))?;
        assert_eq!(world.writes(), before);
        assert_eq!(world.files(1)["note.md"], b"before");
        world.reopen(0)?;
        world.start_watching()?;
        assert_eq!(world.expect_files(&[("note.md", b"draft")])?, ids);
        assert_eq!(world.cursor(), before.0 + 1);
        Ok(())
    }

    #[test]
    fn an_unchanged_save_cannot_hide_a_suppressed_watcher() -> Result<()> {
        let mut world = World::pair()?;
        world.seed(&[("old.md", b"original")])?;
        world.write(0, "old.md", b"downloaded")?;
        world.write(1, "old.md", b"local draft")?;
        for peer in [0, 1] {
            world.rename(peer, "old.md", "note.md")?;
        }
        world.reopen(1)?;
        world.push(0)?;
        let reader = &world.devices[1];
        let mut pull = std::pin::pin!(reader.transfer(Request::Pull));
        world
            .clock
            .run(reader.until(Boundary::Published("note.md"), pull.as_mut()))?;
        assert_eq!(world.files(1)["note.md"], b"downloaded");
        assert_eq!(
            world.write(1, "note.md", b"downloaded"),
            Err(Error::IgnoredEdit)
        );
        assert_eq!(
            world.write(1, "note.md", b"local edit"),
            Err(Error::IgnoredEdit)
        );
        Ok(())
    }

    #[test]
    fn a_stalled_queued_save_needs_an_explicit_recovery_action() -> Result<()> {
        let mut world = World::pair()?;
        let ids = world.seed(&[("note.md", b"before")])?;
        let before = world.writes();
        // The watcher queued the draft, but the notification to the scheduler
        // was lost. Even repeated assertions must leave the draft unpublished.
        world.write(1, "note.md", b"after")?;
        for _ in 0..2 {
            assert!(world.expect_files(&[("note.md", b"after")]).is_err());
            assert_eq!(world.writes(), before);
            assert_eq!(world.files(0)["note.md"], b"before");
            assert_eq!(world.files(1)["note.md"], b"after");
        }
        world.manual_sync(1)?;
        assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
        assert_eq!(world.cursor(), before.0 + 1);
        world.expect_stable()?;
        Ok(())
    }

    #[test]
    fn assertions_neither_heal_a_lagging_replica_nor_accept_a_wrong_vault() -> Result<()> {
        let mut world = World::pair()?;
        assert!(world.sync_in_order(0, 0).is_err());
        assert!(world.sync_in_order(0, 2).is_err());
        assert!(world.seed(&[("a", b"1"), ("a", b"2")]).is_err());
        world.expect_files(&[])?;
        world.write(0, "a.md", "one")?;
        let untouched = world.writes();
        assert!(world.sync_sequence(&[0, 1, 0]).is_err());
        assert!(world.sync_sequence(&[0, 1, 2]).is_err());
        assert_eq!(world.writes(), untouched);
        world.push(0)?;
        let before = world.writes();
        assert!(world.expect_stable().is_err());
        assert!(world.expect_files(&[("a.md", b"one")]).is_err());
        assert_eq!(world.writes(), before);
        assert!(world.files(1).is_empty());
        world.pull_all()?;
        for expected in [
            &[][..],
            &[("a.md", b"two".as_slice())],
            &[("a.md", b"one".as_slice()), ("b.md", b"")],
            &[("a.md", b"one".as_slice()), ("a.md", b"one")],
        ] {
            assert!(world.expect_files(expected).is_err());
        }
        world.expect_files(&[("a.md", b"one")])?;
        world.delete(0, "a.md")?;
        world.converge()?;
        world.expect_files(&[])?;
        world.expect_stable()?;
        Ok(())
    }
}

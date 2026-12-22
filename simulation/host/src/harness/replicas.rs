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

    /// Publish one offline editor's work before the other sees the update.
    /// Keep the number of syncs explicit for tests of conflict resolution.
    pub fn sync_in_order(&self, first: usize, second: usize) -> Result<()> {
        if first == second || first.max(second) >= self.devices.len() {
            return Err("sync order requires two different devices in this world".into());
        }
        self.push(first)?;
        self.pull(second)?;
        self.push(second)?;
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
                    return Err(format!("peer {peer} wrong file contents at {path}").into());
                }
                _ => {}
            }
        }
        if let Some(path) = actual.keys().find(|path| !expected.contains_key(*path)) {
            return Err(format!("peer {peer} unexpected file {path}").into());
        }
        self.verify_store(peer)
    }

    /// Check current replicas, join a new one with no local history, then
    /// rescan and sync each. Even a redundant upload or commit is a failure.
    pub fn expect_stable(&mut self) -> Result<Identities> {
        let files = self.files(0);
        let ids = self.expect_snapshot(&files)?;
        let before = self.writes();
        let fresh = self.join()?;
        self.pull(fresh)?;
        if self.check_files(fresh, &files)? != ids || self.writes() != before {
            return Err("fresh replica changed identities or wrote to the server".into());
        }
        for peer in 0..=fresh {
            self.scan(peer)?;
            self.push(peer)?;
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
    fn assertions_neither_heal_a_lagging_replica_nor_accept_a_wrong_vault() -> Result<()> {
        let mut world = World::pair()?;
        assert!(world.sync_in_order(0, 0).is_err());
        assert!(world.sync_in_order(0, 2).is_err());
        assert!(world.seed(&[("a", b"1"), ("a", b"2")]).is_err());
        world.expect_files(&[])?;
        world.write(0, "a.md", "one")?;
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

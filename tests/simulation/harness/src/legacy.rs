//! Start at the upgrade boundary. Every device communicates over V3.
use super::{
    replicas::{Identities, expected_files},
    *,
};

impl World {
    /// Only the server has the old files. All devices start with empty stores.
    pub fn seed_legacy(&self, files: &[(&str, &[u8])]) -> Result<Identities> {
        let expected = expected_files(files)?;
        let source = self.simulation.join()?;
        let snapshot: Vec<_> = files
            .iter()
            .map(|&(name, bytes)| LegacyFile::Stored(name, bytes))
            .collect();
        let ids = self.clock.run(source.load_legacy(&snapshot))?;
        let ids = files
            .iter()
            .map(|(name, _)| name.to_string())
            .zip(ids)
            .collect();
        self.pull_all()?;
        if self.expect_snapshot(&expected)? != ids {
            return Err("V3 pull changed legacy file identities".into());
        }
        Ok(ids)
    }

    /// Peer 0 also has a pre-upgrade checkpoint and any unsent edits.
    /// The returned IDs follow the fixture order, including deleted files.
    pub fn from_legacy<const N: usize>(files: [LegacyFile<'_>; N]) -> Result<(Self, [String; N])> {
        let world = World::pair()?;
        let ids = world.clock.run(world.devices[0].load_legacy(&files))?;
        Ok((
            world,
            ids.try_into().map_err(|_| "Incomplete legacy checkpoint")?,
        ))
    }
}

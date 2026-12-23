use super::*;
use sync_runtime::history::{Entry, Version};

/// A selection can outlive the session that listed it.
pub struct Selection {
    path: String,
    version: Version,
}

impl World {
    pub fn select_version(&self, peer: usize, path: &str, revision: u64) -> Result<Selection> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        let version = self.clock.run(device.select_version(path, revision))?;
        Ok(Selection {
            path: path.into(),
            version,
        })
    }

    pub fn preview_version(&self, peer: usize, selection: &Selection) -> Result<(String, Vec<u8>)> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock
            .run(device.preview_version(&selection.path, &selection.version))
    }

    pub fn restore_version(&self, peer: usize, selection: &Selection) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock
            .run(device.restore_version(&selection.path, &selection.version))
    }

    /// Select tombstones by their original identity and deletion revision.
    /// Return the number restored and the number that could not be restored.
    pub fn restore_deleted(&self, peer: usize, entries: &[(&str, u64)]) -> Result<(usize, usize)> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        let entries = entries
            .iter()
            .map(|&(id, revision)| Entry {
                entry_id: id.into(),
                revision,
            })
            .collect();
        let result = self.clock.run(device.restore_deleted(entries))?;
        Ok((result.restored, result.failures.len()))
    }

    /// Drop a restore after the server applied it but before the reply.
    pub fn interrupt_restore(&mut self, peer: usize, selection: &Selection) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(device.faults().inject(
            Fault::AfterCommit,
            0,
            device.restore_version(&selection.path, &selection.version),
        ))?;
        self.reopen(peer)
    }
}

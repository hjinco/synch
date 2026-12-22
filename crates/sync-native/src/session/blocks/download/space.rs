//! Disk admission for private downloads and the later verified install.
//! The original is captured by rename, so the backup occupies its existing
//! allocation. Replacements can first try a hard link on the journal volume
//! and then fall back to a move beside a mounted destination.
use super::*;
use crate::vault::volume;
use std::path::Path;
use sync_resources::disk::{Budget, Reservation, Volume};

static DISK: Budget = Budget::new();

fn existing_volume(path: &Path) -> Result<Volume> {
    for dir in path.ancestors() {
        if dir.try_exists()? {
            return volume(dir);
        }
    }
    Err(Error::StaleLocal)
}

fn install_volumes(vault: &Vault, path: &str, replacing: bool) -> Result<Vec<Volume>> {
    let target = vault.path(path)?;
    let destination = existing_volume(target.parent().ok_or(Error::StaleLocal)?)?;
    let mut copies = vec![destination];
    if replacing {
        let journal = existing_volume(&vault.replacement_directory()?)?;
        if journal.id != destination.id {
            copies.push(journal);
        }
    }
    Ok(copies)
}

pub(super) struct Space {
    reservation: Reservation<'static>,
}

impl Space {
    pub(super) fn open(
        vault: &Vault,
        path: &str,
        length: u64,
        replacing: bool,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<(File, Self)> {
        Self::reserve(vault, length, Some((path, replacing)), check)
    }

    pub(super) fn reserve(
        vault: &Vault,
        length: u64,
        install: Option<(&str, bool)>,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<(File, Self)> {
        let temp = std::env::temp_dir().canonicalize()?;
        if temp.starts_with(vault.path("")?) {
            return Err(invalid("Download staging must be outside the vault"));
        }
        let reservation = DISK
            .reserve(|| -> Result<_> {
                check()?;
                let mut copies = vec![(volume(&temp)?, length)];
                if let Some((path, replacing)) = install {
                    let installs = install_volumes(vault, path, replacing)?;
                    copies.extend(installs.iter().map(|&volume| (volume, length)));
                }
                #[cfg(synch_adaptive_e2e)]
                if std::env::var("SYNCH_TEST_DISK_FULL").as_deref() == Ok("open") {
                    copies[0].0.available = 0;
                }
                Ok(copies)
            })?
            .ok_or(Error::StorageFull)?;
        check()?;
        let data = tempfile::tempfile_in(temp)?;
        Ok((data, Self { reservation }))
    }

    pub(super) fn appended(&mut self, bytes: u64) {
        self.reservation.written(0, bytes);
    }

    /// A mount or available capacity can change while waiting on the network.
    pub(super) fn check(
        &self,
        vault: &Vault,
        path: &str,
        length: u64,
        replacing: bool,
    ) -> Result<()> {
        let current = install_volumes(vault, path, replacing)?;
        if current
            .iter()
            .map(|v| v.id)
            .ne(self.reservation.volumes().skip(1))
        {
            return Err(Error::StaleLocal);
        }
        #[cfg(synch_adaptive_e2e)]
        if std::env::var("SYNCH_TEST_DISK_FULL").as_deref() == Ok("install") {
            return Err(Error::StorageFull);
        }
        if current.iter().any(|v| v.available < length) {
            return Err(Error::StorageFull);
        }
        Ok(())
    }
}

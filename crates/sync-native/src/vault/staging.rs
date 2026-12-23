//! These files live on the destination volume for atomic publication. Downloads
//! must be authenticated before entering this path. Unfinished decryption
//! needs separate private storage outside the vault.
use super::*;
use std::num::NonZeroUsize;
use sync_vault_io::staging::{Staging as ChunkStage, VerifiedChunk, stage_verified_chunks};
use tempfile::{Builder, NamedTempFile};

mod recovery;
const PRIVATE: &str = ".synch/downloads-v1/cli";

pub(crate) struct Staging {
    vault: Vault,
    path: String,
    directory: String,
    tmp: Option<NamedTempFile>,
    expected: u64,
    remaining: u64,
}

/// Only a complete, flushed file can be published. No source buffer is kept.
pub(crate) struct Ready {
    staging: Staging,
    snapshot: fs::Metadata,
}

enum OwnedPublish {
    Create(String),
    Overwrite,
}

impl OwnedPublish {
    fn as_ref(&self) -> Publish<'_> {
        match self {
            Self::Create(operation) => Publish::Create(operation),
            Self::Overwrite => Publish::Overwrite,
        }
    }
}

impl Vault {
    pub(super) async fn stage_verified_bytes(
        &self,
        path: &str,
        content: &VerifiedContent<Vec<u8>>,
    ) -> Result<Ready> {
        const WINDOW: NonZeroUsize = NonZeroUsize::new(256 * 1024).unwrap();
        let vault = self.clone();
        let owned_path = path.to_owned();
        let expected = content.bytes().len() as u64;
        let stage =
            crate::run_blocking(move || Staging::begin(&vault, &owned_path, expected)).await?;
        stage_verified_chunks(stage, content, WINDOW).await
    }

    /// Copy a complete private download to the destination volume. Bind
    /// the hash check to the same temporary name that we publish.
    pub(crate) fn create_streamed(
        &self,
        path: &str,
        operation: &str,
        source: &mut fs::File,
        length: u64,
        hash: &str,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<bool> {
        use std::io::Seek;
        // Bind mounts can share a device ID but reject cross-mount renames.
        // Only a failed no-clobber move permits a second installation copy.
        let mut adjacent = false;
        loop {
            source.rewind()?;
            let mut stage = Staging::download(self, path, length, adjacent)?;
            let mut receipt = recovery::JournalEntry::record(&stage, hash)?;
            let written = receipt.copy(
                &mut *source,
                stage.tmp.as_mut().unwrap().as_file_mut(),
                check,
            )?;
            if written != length {
                return Err(Error::StaleLocal);
            }
            stage.remaining = 0;
            let ready = stage.finish()?;
            let tmp = ready.staging.tmp.as_ref().unwrap();
            if source::captured_hash(tmp.path())? != hash {
                return Err(Error::StaleLocal);
            }
            check()?;
            match ready.try_install(Publish::Create(operation))? {
                Some(installed) => return Ok(installed),
                None if !adjacent && path.contains('/') => adjacent = true,
                None => return Err(io::Error::from(io::ErrorKind::CrossesDevices).into()),
            }
        }
    }

    pub(super) fn stage_bytes(&self, path: &str, bytes: &[u8]) -> Result<Ready> {
        Staging::begin(self, path, bytes.len() as u64)?
            .append(bytes)?
            .finish()
    }
}

fn check_name(
    vault: &Vault,
    directory: &str,
    tmp: &NamedTempFile,
    open: &fs::Metadata,
) -> Result<fs::Metadata> {
    vault.path(directory)?;
    let current = tmp.path().symlink_metadata()?;
    if !current.is_file() {
        return Err(Error::StaleLocal);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if open.dev() != current.dev() || open.ino() != current.ino() {
            return Err(Error::StaleLocal);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = open;
        let original = same_file::Handle::from_file(tmp.as_file().try_clone()?)?;
        if original != same_file::Handle::from_path(tmp.path())? {
            return Err(Error::StaleLocal);
        }
    }
    Ok(current)
}

fn cleanup_tmp(vault: Vault, directory: String, mut tmp: NamedTempFile) {
    if tmp
        .as_file()
        .metadata()
        .map_err(Error::from)
        .and_then(|open| check_name(&vault, &directory, &tmp, &open))
        .is_err()
    {
        tmp.disable_cleanup(true);
    }
    drop(tmp);
}

impl Staging {
    fn begin(vault: &Vault, path: &str, expected: u64) -> Result<Self> {
        vault.target(path)?;
        let parent = path.rsplit_once('/').map_or("", |(parent, _)| parent);
        Self::in_directory(vault, path, expected, parent.into())
    }

    // A crash during the installation copy must not expose a partial file
    // beside a user's notes. Keep this copy under a reserved, never-scanned
    // directory on the same volume, including nested mounts.
    fn download(vault: &Vault, path: &str, expected: u64, adjacent: bool) -> Result<Self> {
        let target = vault.target(path)?;
        let destination = volume(target.parent().ok_or(Error::StaleLocal)?)?;
        if !adjacent && volume(&vault.root)?.id == destination.id {
            crate::app_data::private_dir(&vault.path(PRIVATE)?)?;
            if volume(&vault.path(PRIVATE)?)?.id == destination.id {
                return Self::in_directory(vault, path, expected, PRIVATE.into());
            }
        }
        let (parent, _) = path.rsplit_once('/').ok_or(Error::StaleLocal)?;
        let directory = format!("{parent}/{PRIVATE}");
        crate::app_data::private_dir(&vault.path(&directory)?)?;
        if volume(&vault.path(&directory)?)?.id != destination.id {
            return Err(Error::StaleLocal);
        }
        Self::in_directory(vault, path, expected, directory)
    }

    fn in_directory(vault: &Vault, path: &str, expected: u64, directory: String) -> Result<Self> {
        let tmp = Builder::new()
            .prefix(".synch-write-")
            .tempfile_in(vault.path(&directory)?)?;
        Ok(Self {
            vault: vault.clone(),
            path: path.to_owned(),
            directory,
            tmp: Some(tmp),
            expected,
            remaining: expected,
        })
    }

    // Consume the stage on error, including after a partial write.
    fn append(mut self, bytes: &[u8]) -> Result<Self> {
        self.remaining = self
            .remaining
            .checked_sub(bytes.len() as u64)
            .ok_or_else(|| Error::Local("Staged write exceeds the expected length".into()))?;
        self.tmp.as_mut().unwrap().write_all(bytes)?;
        Ok(self)
    }

    fn finish(self) -> Result<Ready> {
        let file = self.tmp.as_ref().unwrap().as_file();
        let snapshot = file.metadata()?;
        if self.remaining != 0 || snapshot.len() != self.expected {
            return Err(Error::Local("Incomplete staged write".into()));
        }
        self.vault.sync_install(file, Some(&snapshot))?;
        Ok(Ready {
            staging: self,
            snapshot,
        })
    }

    // Publication and cancellation may both follow an asynchronous snapshot
    // check. Never rename or unlink a different file that took the temp name.
    fn check_name(&self, open: &fs::Metadata) -> Result<fs::Metadata> {
        check_name(
            &self.vault,
            &self.directory,
            self.tmp.as_ref().unwrap(),
            open,
        )
    }
}

impl ChunkStage for Staging {
    type Error = Error;
    type Bytes = Vec<u8>;
    type Ready = Ready;

    async fn append(self, chunk: VerifiedChunk<'_, Vec<u8>>) -> Result<Self> {
        let (bytes, range) = chunk.into_parts();
        let slice = bytes[range].to_vec();
        crate::run_blocking(move || Staging::append(self, &slice)).await
    }

    async fn finish(self) -> Result<Self::Ready> {
        crate::run_blocking(move || Staging::finish(self)).await
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let Some(tmp) = self.tmp.take() else { return };
        let vault = self.vault.clone();
        let directory = std::mem::take(&mut self.directory);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn_blocking(move || cleanup_tmp(vault, directory, tmp));
        } else {
            cleanup_tmp(vault, directory, tmp);
        }
    }
}

impl Ready {
    pub(super) fn install(self, mode: Publish<'_>) -> Result<bool> {
        self.try_install(mode)?
            .ok_or_else(|| io::Error::from(io::ErrorKind::CrossesDevices).into())
    }

    /// None means the private copy must be on a different mount.
    fn try_install(mut self, mode: Publish<'_>) -> Result<Option<bool>> {
        let stage = &mut self.staging;
        let dest = stage.vault.target(&stage.path)?;
        let current = stage.check_name(&self.snapshot)?;
        if current.len() != self.snapshot.len()
            || current.modified()? != self.snapshot.modified()?
        {
            return Err(Error::StaleLocal);
        }
        let tmp = stage.tmp.take().unwrap();
        let result = match mode {
            Publish::Create(_) => tmp.persist_noclobber(&dest),
            Publish::Overwrite => tmp.persist(&dest),
        };
        // Close a published file before ordering the directory entry.
        if let Err(error) = result.map(drop) {
            // Failed publication returns ownership. Use the same guarded
            // cleanup as cancellation, even for a normal create collision.
            stage.tmp = Some(error.file);
            if matches!(mode, Publish::Create(_))
                && error.error.kind() == io::ErrorKind::AlreadyExists
            {
                return Ok(Some(false));
            }
            if error.error.kind() == io::ErrorKind::CrossesDevices {
                return Ok(None);
            }
            return Err(error.error.into());
        }
        #[cfg(unix)]
        stage
            .vault
            .sync_install(&fs::File::open(dest.parent().unwrap())?, None)?;
        Ok(Some(true))
    }
}

impl StagedWrite for Ready {
    type Error = Error;
    async fn publish(self, mode: Publish<'_>) -> Result<bool> {
        let mode = match mode {
            Publish::Create(operation) => OwnedPublish::Create(operation.to_owned()),
            Publish::Overwrite => OwnedPublish::Overwrite,
        };
        crate::run_blocking(move || self.install(mode.as_ref())).await
    }
}

#[cfg(test)]
mod tests;

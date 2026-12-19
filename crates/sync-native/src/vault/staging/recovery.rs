//! The replica writer lock excludes active installers during recovery.
//! Keep ownership records outside the vault. A reserved filename alone
//! never authorizes deleting a file, including on a nested mount.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Seek},
    time::SystemTime,
};

#[derive(Serialize, Deserialize, PartialEq)]
struct Identity {
    volume: u64,
    file: u64,
    created: Option<SystemTime>,
}

impl Identity {
    fn read(file: &fs::File) -> Result<Self> {
        let metadata = file.metadata()?;
        #[cfg(unix)]
        let (volume, file) = {
            use std::os::unix::fs::MetadataExt;
            (metadata.dev(), metadata.ino())
        };
        #[cfg(windows)]
        let (volume, file) = {
            let info = winapi_util::file::information(file)?;
            (info.volume_serial_number(), info.file_index())
        };
        Ok(Self {
            volume,
            file,
            created: metadata.created().ok(),
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    directory: String,
    name: String,
    identity: Identity,
    length: u64,
    hash: String,
}

impl Receipt {
    fn cleanup(&self, vault: &Vault, prefix: [u8; 32]) -> Result<()> {
        if !(self.directory == PRIVATE || self.directory.ends_with(&format!("/{PRIVATE}")))
            || !self.name.starts_with(".synch-write-")
            || self.name.contains('/')
        {
            return Ok(());
        }
        let relative = format!("{}/{}", self.directory, self.name);
        let Some(path) = vault.resolve(&relative)? else {
            return Ok(());
        };
        let metadata = match path.symlink_metadata() {
            Ok(m) if m.is_file() => m,
            Ok(_) => return Ok(()),
            Err(e) if missing(&e) => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        if metadata.len() > self.length || self.identity.file == 0 {
            return Ok(());
        }
        let mut capture = source::Capture::open(&path)?;
        if Identity::read(capture.file())? != self.identity {
            return Ok(());
        }
        // A file ID can survive an in-place edit. Only a complete file or
        // the exact last checkpoint can be attributed to this installer.
        let expected = if metadata.len() == self.length {
            self.hash.clone()
        } else {
            if self.identity.created.is_none() {
                return Ok(());
            }
            prefix.iter().map(|b| format!("{b:02x}")).collect()
        };
        if capture.hash(&path)? == expected && vault.resolve(&relative)?.is_some() {
            capture.check(&path)?;
            fs::remove_file(&path)?;
            sync_dir(path.parent().unwrap())?;
        }
        Ok(())
    }
}

pub(super) struct JournalEntry {
    path: PathBuf,
    checkpoint: fs::File,
}

impl JournalEntry {
    #[cfg(test)]
    pub(super) fn abandon(mut self) {
        self.path.clear();
    }

    pub(super) fn record(stage: &Staging<'_>, hash: &str) -> Result<Self> {
        let dir = &stage.vault.download_journal;
        crate::app_data::private_dir(dir)?;
        let tmp = stage.tmp.as_ref().unwrap();
        let receipt = Receipt {
            directory: stage.directory.clone(),
            name: tmp
                .path()
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            identity: Identity::read(tmp.as_file())?,
            length: stage.expected,
            hash: hash.to_owned(),
        };
        let path = dir.join(uuid::Uuid::new_v4().to_string());
        let mut file = NamedTempFile::new_in(dir)?;
        file.write_all(&Sha256::digest([]))?;
        serde_json::to_writer(&mut file, &receipt)?;
        file.as_file().sync_all()?;
        let checkpoint = file.persist_noclobber(&path).map_err(|e| e.error)?;
        sync_dir(dir)?;
        Ok(Self { path, checkpoint })
    }

    // The receipt stays constant in size. A torn checkpoint or an interrupted
    // write inside a window cannot match the on-disk bytes, so keep them.
    pub(super) fn copy(
        &mut self,
        mut source: impl Read,
        output: &mut fs::File,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<u64> {
        let mut buffer = vec![0; 256 * 1024];
        let mut digest = Sha256::new();
        let mut written = 0;
        loop {
            check()?;
            let n = source.read(&mut buffer)?;
            if n == 0 {
                return Ok(written);
            }
            output.write_all(&buffer[..n])?;
            written += n as u64;
            digest.update(&buffer[..n]);
            self.checkpoint.rewind()?;
            self.checkpoint.write_all(&digest.clone().finalize())?;
        }
    }
}

impl Drop for JournalEntry {
    fn drop(&mut self) {
        // A stale receipt is harmless if publication already moved the file.
        let _ = fs::remove_file(&self.path);
    }
}

impl Vault {
    pub(in crate::vault) fn recover_downloads(&self) -> Result<()> {
        let dir = &self.download_journal;
        match dir.symlink_metadata() {
            Ok(m) if m.is_dir() => (),
            Ok(_) => return Err(Error::Local("Invalid installation journal".into())),
            Err(e) if missing(&e) => return Ok(()),
            Err(e) => return Err(e.into()),
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if !entry.file_type()?.is_file()
                || uuid::Uuid::parse_str(&entry.file_name().to_string_lossy()).is_err()
            {
                continue;
            }
            let mut journal = fs::File::open(entry.path())?;
            let mut prefix = [0; 32];
            journal.read_exact(&mut prefix)?;
            let receipt: Receipt = serde_json::from_reader(journal)?;
            receipt.cleanup(self, prefix)?;
            fs::remove_file(entry.path())?;
        }
        Ok(())
    }
}

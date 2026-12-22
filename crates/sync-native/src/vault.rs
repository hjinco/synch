mod conditional;
mod source;
pub(crate) use source::Source;
mod staging;
mod volume;
use crate::Error;
use chrono::{Datelike, Local, Timelike};
use std::{
    collections::HashSet,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};
use sync_content::blob::VerifiedContent;
use sync_runtime::rules::{self, LocalTime, PathClass, PathRules};
use sync_vault_io::{
    Expected, Writer,
    staging::{Publish, StagedWrite},
};
use sync_vault_store::Stat;
pub(crate) use volume::volume;
type Result<T> = std::result::Result<T, Error>;

#[derive(Clone)]
pub struct Vault {
    root: PathBuf,
    download_journal: PathBuf,
    root_handle: Arc<same_file::Handle>,
    pub(crate) rules: Arc<PathRules>,
    unsupported_replacements: Arc<Mutex<HashSet<String>>>,
    #[cfg(target_os = "macos")]
    store_device: u64,
}
fn valid_path(path: &str) -> bool {
    (!cfg!(windows) || rules::portable(path))
        && !path.contains(['\\', '\0', ':'])
        && path
            .split('/')
            .all(|s| !s.is_empty() && s != "." && s != "..")
}
fn missing(e: &io::Error) -> bool {
    matches!(
        e.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
    )
}
fn stat(m: &fs::Metadata) -> Result<Stat> {
    let t = m.modified()?;
    let ms = match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_secs_f64() * 1000.,
        Err(e) => -e.duration().as_secs_f64() * 1000.,
    };
    Ok(Stat {
        mtime: ms,
        size: m.len() as f64,
    })
}
pub fn local_time() -> LocalTime {
    let t = Local::now();
    LocalTime {
        year: t.year() as u32,
        month: t.month(),
        day: t.day(),
        hour: t.hour(),
        minute: t.minute(),
        second: t.second(),
    }
}
impl Vault {
    pub(crate) fn new(root: &Path, state_dir: &Path) -> Result<Self> {
        let root = root.canonicalize()?;
        if !root.is_dir() {
            return Err(Error::Local("Expected a vault directory".into()));
        }
        #[cfg(target_os = "macos")]
        let store_device = {
            use std::os::unix::fs::MetadataExt;
            state_dir.metadata()?.dev()
        };
        Ok(Self {
            #[cfg(target_os = "macos")]
            store_device,
            download_journal: state_dir.join("downloads-v1"),
            root_handle: Arc::new(same_file::Handle::from_path(&root)?),
            root,
            unsupported_replacements: Default::default(),
            rules: Arc::new(PathRules {
                config_dir: ".obsidian".into(),
                file_rules: Default::default(),
                vault_config_rules: Default::default(),
            }),
        })
    }
    // Repeat ancestor checks at each filesystem operation. Exclusions in a scan
    // must also apply if a link is installed before the transfer starts.
    fn resolve(&self, path: &str) -> Result<Option<PathBuf>> {
        let metadata = self.root.symlink_metadata()?;
        #[cfg(unix)]
        let same_root = {
            use std::os::unix::fs::MetadataExt;
            self.root_handle.dev() == metadata.dev() && self.root_handle.ino() == metadata.ino()
        };
        #[cfg(windows)]
        let same_root = *self.root_handle == same_file::Handle::from_path(&self.root)?;
        if !metadata.is_dir() || !same_root {
            return Err(Error::Local("Vault root was replaced".into()));
        }
        if path.is_empty() {
            return Ok(Some(self.root.clone()));
        }
        if !valid_path(path) {
            return Ok(None);
        }
        let mut current = self.root.clone();
        for part in path.split('/') {
            current.push(part);
            match current.symlink_metadata() {
                Ok(m) if m.is_symlink() => return Ok(None),
                Err(e) if !missing(&e) => return Err(e.into()),
                _ => (),
            }
        }
        Ok(Some(current))
    }
    pub(crate) fn path(&self, path: &str) -> Result<PathBuf> {
        self.resolve(path)?
            .ok_or_else(|| Error::Local(format!("Unsafe vault path: {path}")))
    }
    fn target(&self, path: &str) -> Result<PathBuf> {
        // On case-insensitive filesystems an alternate spelling of a reserved
        // directory can address the same data, even for a not-yet-created leaf.
        if path.is_empty() || self.forbidden(path) {
            return Err(Error::Local(format!(
                "Refusing to modify protected path: {path}"
            )));
        }
        self.path(path)
    }
    fn forbidden(&self, path: &str) -> bool {
        rules::forbidden(&rules::path_alias_key(path), &self.rules.config_dir)
    }
    pub fn excluded(&self, path: &str) -> Result<bool> {
        Ok(self.forbidden(path) || self.resolve(path)?.is_none())
    }
    pub fn same(&self, a: &str, b: &str) -> Result<bool> {
        let (Some(a), Some(b)) = (self.resolve(a)?, self.resolve(b)?) else {
            return Ok(false);
        };
        match (a.canonicalize(), b.canonicalize()) {
            (Ok(a), Ok(b)) => Ok(a == b),
            (Err(e), _) | (_, Err(e)) if missing(&e) => Ok(false),
            (Err(e), _) | (_, Err(e)) => Err(e.into()),
        }
    }
    pub fn file_stat(&self, path: &str) -> Result<Option<Stat>> {
        match self.path(path)?.metadata() {
            Ok(m) if m.is_file() => Ok(Some(stat(&m)?)),
            Ok(_) => Ok(None),
            Err(e) if missing(&e) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
    pub fn physical(&self, path: &str) -> Result<Option<String>> {
        let Some(p) = self.resolve(path)? else {
            return Ok(None);
        };
        match p.canonicalize() {
            Ok(p) => {
                let relative = p
                    .strip_prefix(&self.root)
                    .map_err(|_| Error::Local("File is outside the vault".into()))?;
                Ok(Some(
                    relative
                        .iter()
                        .map(|s| {
                            s.to_str()
                                .ok_or_else(|| Error::Local("Invalid vault path".into()))
                        })
                        .collect::<Result<Vec<_>>>()?
                        .join("/"),
                ))
            }
            Err(e) if missing(&e) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
    #[cfg(test)]
    pub fn list(&self) -> Result<Vec<(String, Stat)>> {
        self.list_checked(&|| Ok(()))
    }
    pub(crate) fn list_checked(
        &self,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<Vec<(String, Stat)>> {
        let mut queue = vec![String::new()];
        let mut files = Vec::new();
        while let Some(folder) = queue.pop() {
            let dir = self.path(&folder)?;
            for entry in fs::read_dir(dir)? {
                check()?;
                let entry = entry?;
                let name = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| Error::Local("Vault filename is not valid UTF-8".into()))?;
                let path = if folder.is_empty() {
                    name
                } else {
                    format!("{folder}/{name}")
                };
                if self.forbidden(&path) {
                    continue;
                }
                let ty = entry.file_type()?;
                if ty.is_dir() {
                    let config = rules::classify(&path, &self.rules.config_dir)
                        == PathClass::ReservedConfigManaged;
                    if (config && self.rules.vault_config_rules.enabled)
                        || (!config && !rules::hidden(&path))
                    {
                        queue.push(path);
                    }
                } else if ty.is_file()
                    && self.rules.select(&path, false).included
                    && !self.excluded(&path)?
                {
                    let stat = self.file_stat(&path)?.ok_or(Error::StaleLocal)?;
                    files.push((path, stat));
                }
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(files)
    }
    // Order ordinary file installation ahead of later SQLite commits. On macOS
    // a barrier orders writes without draining the entire device for each note.
    // Credentials and conditional merge journals keep their full flushes.
    fn sync_install(&self, file: &fs::File, _snapshot: Option<&fs::Metadata>) -> io::Result<()> {
        #[cfg(target_os = "macos")]
        {
            use std::os::{fd::AsRawFd, unix::fs::MetadataExt};
            let device = match _snapshot {
                Some(metadata) => metadata.dev(),
                None => file.metadata()?.dev(),
            };
            if device != self.store_device {
                // The SQLite cursor commits on another volume and cannot order this write.
                return file.sync_all();
            }
            // SAFETY: file owns the live descriptor. This fcntl command takes no argument.
            if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_BARRIERFSYNC) } == 0 {
                return Ok(());
            }
            let error = io::Error::last_os_error();
            if !matches!(
                error.raw_os_error(),
                Some(libc::EINVAL | libc::ENOTSUP | libc::ENOTTY)
            ) {
                return Err(error);
            }
            // Older volumes can lack barrier support. Keep the full flush there.
        }
        file.sync_all()
    }
}
pub(crate) fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(dir)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}
impl Writer for Vault {
    type Error = Error;
    type Bytes = Vec<u8>;
    type Text = String;
    fn invalid(message: &str) -> Error {
        Error::Local(message.into())
    }
    fn protected(&self, path: &str) -> Result<bool> {
        self.excluded(path)
    }
    fn decode(bytes: &Vec<u8>) -> Option<String> {
        std::str::from_utf8(bytes).ok().map(str::to_owned)
    }
    async fn exists(&self, path: &str) -> Result<bool> {
        let vault = self.clone();
        let path = path.to_owned();
        crate::run_blocking(move || match vault.path(&path)?.symlink_metadata() {
            Ok(_) => Ok(true),
            Err(e) if missing(&e) => Ok(false),
            Err(e) => Err(e.into()),
        })
        .await
    }
    async fn mkdir(&self, path: &str) -> Result<()> {
        let vault = self.clone();
        let path = path.to_owned();
        crate::run_blocking(move || {
            fs::create_dir_all(vault.target(&path)?)?;
            Ok(())
        })
        .await
    }
    async fn read(&self, path: &str) -> Result<Vec<u8>> {
        let vault = self.clone();
        let path = path.to_owned();
        crate::run_blocking(move || vault.read_bytes(&path)).await
    }
    async fn stage_verified<'a>(
        &'a self,
        path: &'a str,
        content: &'a VerifiedContent<Vec<u8>>,
    ) -> Result<impl StagedWrite<Error = Error> + 'a> {
        sync_vault_io::parents(self, path).await?;
        self.stage_verified_bytes(path, content).await
    }
    async fn binary(&self, path: &str, bytes: &Vec<u8>) -> Result<()> {
        let vault = self.clone();
        let path = path.to_owned();
        let bytes = bytes.clone();
        crate::run_blocking(move || {
            vault
                .stage_bytes(&path, &bytes)?
                .install(Publish::Overwrite)
                .map(drop)
        })
        .await
    }
    async fn text(&self, path: &str, text: &String) -> Result<()> {
        let vault = self.clone();
        let path = path.to_owned();
        let bytes = text.as_bytes().to_vec();
        crate::run_blocking(move || {
            vault
                .stage_bytes(&path, &bytes)?
                .install(Publish::Overwrite)
                .map(drop)
        })
        .await
    }
    async fn rename(&self, from: &str, to: &str) -> Result<()> {
        let vault = self.clone();
        let from = from.to_owned();
        let to = to.to_owned();
        crate::run_blocking(move || {
            let source = vault.target(&from)?;
            let target = vault.target(&to)?;
            fs::rename(&source, &target)?;
            sync_dir(target.parent().unwrap())?;
            sync_dir(source.parent().unwrap())
        })
        .await
    }
    async fn remove(&self, path: &str) -> Result<()> {
        let vault = self.clone();
        let path = path.to_owned();
        crate::run_blocking(move || {
            let target = vault.target(&path)?;
            if target.symlink_metadata()?.is_dir() {
                fs::remove_dir(&target)?;
            } else {
                fs::remove_file(&target)?;
            }
            sync_dir(target.parent().unwrap())
        })
        .await
    }
    async fn create(&self, path: &str, bytes: &Vec<u8>, operation: &str) -> Result<Option<bool>> {
        let vault = self.clone();
        let path = path.to_owned();
        let bytes = bytes.clone();
        let operation = operation.to_owned();
        crate::run_blocking(move || {
            vault
                .stage_bytes(&path, &bytes)?
                .install(Publish::Create(&operation))
                .map(Some)
        })
        .await
    }
    async fn replace(
        &self,
        path: &str,
        expected: &Expected<'_, Vec<u8>, String>,
        text: &String,
    ) -> Result<Option<bool>> {
        let vault = self.clone();
        let path = path.to_owned();
        let expected = match expected {
            Expected::Bytes(b) => (*b).clone(),
            Expected::Text(t) => t.as_bytes().to_vec(),
        };
        let text = text.clone();
        crate::run_blocking(move || vault.replace_text(&path, &expected, &text).map(Some)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn create_preserves_a_file_saved_while_the_download_was_staged() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let staged = vault.stage_bytes("note.md", b"download").unwrap();
        fs::write(dir.path().join("note.md"), b"edit").unwrap();

        assert!(!staged.install(Publish::Create("operation")).unwrap());
        assert_eq!(vault.read_bytes("note.md").unwrap(), b"edit");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn skips_link_trees_and_aborts_inaccessible_scans() {
        let vault_dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let vault = Vault::new(vault_dir.path(), vault_dir.path()).unwrap();
        fs::write(outside.path().join("private.md"), b"outside").unwrap();
        symlink(outside.path(), vault_dir.path().join("link")).unwrap();
        assert!(vault.excluded("link/private.md").unwrap());
        assert!(vault.stage_bytes("link/private.md", b"wrong").is_err());
        assert!(vault.list().unwrap().is_empty());
        let folder = vault_dir.path().join("blocked");
        fs::create_dir(&folder).unwrap();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o000)).unwrap();
        let inaccessible = fs::read_dir(&folder).is_err();
        let scanned = vault.list();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
        if inaccessible {
            assert!(scanned.is_err());
        }
        assert_eq!(
            fs::read(outside.path().join("private.md")).unwrap(),
            b"outside"
        );
    }
}

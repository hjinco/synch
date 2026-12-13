mod conditional;
use crate::Error;
use chrono::{Datelike, Local, Timelike};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::UNIX_EPOCH,
};
use sync_runtime::{
    mutation::Stat,
    rules::{self, LocalTime, PathClass, PathRules},
    vault::{Expected, Writer},
};
use tempfile::{Builder, NamedTempFile};
type Result<T> = std::result::Result<T, Error>;

#[derive(Clone)]
pub struct Vault {
    root: PathBuf,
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
fn snapshot_error(error: io::Error) -> Error {
    if missing(&error) {
        Error::StaleLocal
    } else {
        error.into()
    }
}
fn open_regular(path: PathBuf) -> Result<fs::File> {
    if !path.symlink_metadata().map_err(snapshot_error)?.is_file() {
        return Err(Error::StaleLocal);
    }
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A FIFO or link can replace the regular file between stat and open.
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = options.open(path).map_err(snapshot_error)?;
    if !file.metadata()?.is_file() {
        return Err(Error::StaleLocal);
    }
    Ok(file)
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
// Re-resolve the path at each check. An editor can replace the directory
// entry while the open file still has the expected size and timestamp.
fn check_identity(open: &same_file::Handle, path: PathBuf) -> Result<()> {
    #[cfg(unix)]
    let same = {
        use std::os::unix::fs::MetadataExt;
        let current = path.symlink_metadata().map_err(snapshot_error)?;
        open.dev() == current.dev() && open.ino() == current.ino()
    };
    #[cfg(not(unix))]
    let same = *open == same_file::Handle::from_file(open_regular(path)?)?;
    if !same {
        return Err(Error::StaleLocal);
    }
    Ok(())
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
    pub(crate) fn new(root: &Path, _database: &Path) -> Result<Self> {
        let root = root.canonicalize()?;
        if !root.is_dir() {
            return Err(Error::Local("Expected a vault directory".into()));
        }
        #[cfg(target_os = "macos")]
        let store_device = {
            use std::os::unix::fs::MetadataExt;
            _database.metadata()?.dev()
        };
        Ok(Self {
            #[cfg(target_os = "macos")]
            store_device,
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
    pub fn list(&self) -> Result<Vec<(String, Stat)>> {
        let mut queue = vec![String::new()];
        let mut files = Vec::new();
        while let Some(folder) = queue.pop() {
            let dir = self.path(&folder)?;
            for entry in fs::read_dir(dir)? {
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
                    && let Some(stat) = self.file_stat(&path)?
                {
                    files.push((path, stat));
                }
            }
        }
        files.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(files)
    }
    fn check_listed_file(
        &self,
        path: &str,
        file: &same_file::Handle,
        expected: Stat,
    ) -> Result<()> {
        let now = stat(&file.as_file().metadata()?)?;
        if now.mtime != expected.mtime || now.size != expected.size {
            return Err(Error::StaleLocal);
        }
        check_identity(file, self.path(path)?)
    }
    // Stream hashes so scanning an attachment does not allocate its body.
    pub fn hash(&self, path: &str, expected: Stat) -> Result<String> {
        let mut file = same_file::Handle::from_file(open_regular(self.path(path)?)?)?;
        self.check_listed_file(path, &file, expected)?;
        let mut digest = Sha256::new();
        io::copy(file.as_file_mut(), &mut digest)?;
        self.check_listed_file(path, &file, expected)?;
        Ok(format!("{:x}", digest.finalize()))
    }
    pub fn read_bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.read_stable(path, |reader| {
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes)?;
            Ok(bytes)
        })
    }
    pub(crate) fn hash_current(&self, path: &str) -> Result<String> {
        self.read_stable(path, |reader| {
            let mut digest = Sha256::new();
            io::copy(reader, &mut digest)?;
            Ok(format!("{:x}", digest.finalize()))
        })
    }
    fn read_stable<T>(
        &self,
        path: &str,
        read: impl FnOnce(&mut io::Take<&mut fs::File>) -> io::Result<T>,
    ) -> Result<T> {
        let mut file = open_regular(self.target(path)?)?;
        let before = file.metadata()?;
        // Leave exactly the growth probe unread when the snapshot still matches.
        let mut reader = (&mut file).take(before.len().saturating_add(1));
        let result = read(&mut reader)?;
        let remaining = reader.limit();
        let after = file.metadata()?;
        if remaining != 1
            || after.len() != before.len()
            || after.modified()? != before.modified()?
        {
            return Err(Error::StaleLocal);
        }
        check_identity(&same_file::Handle::from_file(file)?, self.target(path)?)?;
        Ok(result)
    }
    fn stage(&self, path: &str, bytes: &[u8], create: bool) -> Result<bool> {
        let target = self.target(path)?;
        let mut tmp = Builder::new()
            .prefix(".synch-write-")
            .tempfile_in(target.parent().unwrap())?;
        tmp.write_all(bytes)?;
        self.install(path, tmp, create)
    }
    fn install(&self, path: &str, tmp: NamedTempFile, create: bool) -> Result<bool> {
        self.sync_install(tmp.as_file())?;
        let dest = self.target(path)?;
        if create {
            match tmp.persist_noclobber(&dest) {
                Ok(_) => (),
                Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => return Ok(false),
                Err(e) => return Err(e.error.into()),
            }
        } else {
            tmp.persist(&dest).map_err(|e| e.error)?;
        }
        #[cfg(unix)]
        self.sync_install(&fs::File::open(dest.parent().unwrap())?)?;
        Ok(true)
    }
    // Order ordinary file installation ahead of later SQLite commits. On macOS
    // a barrier orders writes without draining the entire device for each note.
    // Credentials and conditional merge journals keep their full flushes.
    fn sync_install(&self, file: &fs::File) -> io::Result<()> {
        #[cfg(target_os = "macos")]
        {
            use std::os::{fd::AsRawFd, unix::fs::MetadataExt};
            if file.metadata()?.dev() != self.store_device {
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
        match self.path(path)?.symlink_metadata() {
            Ok(_) => Ok(true),
            Err(e) if missing(&e) => Ok(false),
            Err(e) => Err(e.into()),
        }
    }
    async fn mkdir(&self, path: &str) -> Result<()> {
        fs::create_dir_all(self.target(path)?)?;
        Ok(())
    }
    async fn read(&self, path: &str) -> Result<Vec<u8>> {
        self.read_bytes(path)
    }
    async fn binary(&self, path: &str, bytes: &Vec<u8>) -> Result<()> {
        self.stage(path, bytes, false).map(drop)
    }
    async fn text(&self, path: &str, text: &String) -> Result<()> {
        self.stage(path, text.as_bytes(), false).map(drop)
    }
    async fn rename(&self, from: &str, to: &str) -> Result<()> {
        let source = self.target(from)?;
        let target = self.target(to)?;
        fs::rename(&source, &target)?;
        sync_dir(target.parent().unwrap())?;
        sync_dir(source.parent().unwrap())
    }
    async fn remove(&self, path: &str) -> Result<()> {
        let target = self.target(path)?;
        if target.symlink_metadata()?.is_dir() {
            fs::remove_dir(&target)?;
        } else {
            fs::remove_file(&target)?;
        }
        sync_dir(target.parent().unwrap())
    }
    async fn create(&self, path: &str, bytes: &Vec<u8>, _: &str) -> Result<Option<bool>> {
        self.stage(path, bytes, true).map(Some)
    }
    async fn replace(
        &self,
        path: &str,
        expected: &Expected<'_, Vec<u8>, String>,
        text: &String,
    ) -> Result<Option<bool>> {
        self.replace_text(
            path,
            match expected {
                Expected::Bytes(b) => b,
                Expected::Text(t) => t.as_bytes(),
            },
            text,
        )
        .map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn hashing_checks_the_listing_before_accepting_a_digest() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "file.bin";
        fs::write(dir.path().join(path), b"data").unwrap();
        let listed = vault.file_stat(path).unwrap().unwrap();
        assert_eq!(
            vault.hash(path, listed).unwrap(),
            format!("{:x}", Sha256::digest(b"data"))
        );

        fs::write(dir.path().join(path), b"longer").unwrap();
        assert!(matches!(vault.hash(path, listed), Err(Error::StaleLocal)));
    }

    #[test]
    fn current_hash_matches_buffered_reads_and_respects_protected_paths() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        for len in [0, 1, 1_048_577] {
            fs::write(dir.path().join("data.bin"), vec![0x5a; len]).unwrap();
            let bytes = vault.read_bytes("data.bin").unwrap();
            assert_eq!(
                vault.hash_current("data.bin").unwrap(),
                format!("{:x}", Sha256::digest(bytes))
            );
        }
        fs::create_dir(dir.path().join(".git")).unwrap();
        fs::write(dir.path().join(".git/config"), b"private").unwrap();
        assert!(vault.hash_current(".git/config").is_err());
    }

    #[test]
    fn digest_checks_report_disappeared_and_non_file_paths_as_stale() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        fs::create_dir(dir.path().join("folder")).unwrap();
        for path in ["missing", "folder"] {
            assert!(matches!(vault.hash_current(path), Err(Error::StaleLocal)));
        }
        fs::write(dir.path().join("removed"), b"old").unwrap();
        let result = vault.read_stable("removed", |reader| {
            let n = io::copy(reader, &mut Sha256::new())?;
            fs::remove_file(dir.path().join("removed"))?;
            Ok(n)
        });
        assert!(matches!(result, Err(Error::StaleLocal)));
    }

    #[cfg(unix)]
    #[test]
    fn digest_rejects_a_fifo_in_place_of_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let status = std::process::Command::new("mkfifo")
            .arg(dir.path().join("pipe"))
            .status()
            .unwrap();
        assert!(status.success());
        assert!(matches!(vault.hash_current("pipe"), Err(Error::StaleLocal)));
    }

    #[test]
    fn stable_read_rejects_replacement_and_growth_during_hashing() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "data.bin";
        for replace in [false, true] {
            fs::write(dir.path().join(path), b"old").unwrap();
            let result = vault.read_stable(path, |reader| {
                if replace {
                    vault.stage(path, b"new", false).unwrap();
                } else {
                    fs::write(dir.path().join(path), b"longer")?;
                }
                io::copy(reader, &mut Sha256::new())
            });
            assert!(matches!(result, Err(Error::StaleLocal)));
        }
    }

    #[test]
    fn scan_rejects_a_replaced_file_even_when_the_open_file_is_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let path = "note.md";
        fs::write(dir.path().join(path), b"old").unwrap();
        let listed = vault.file_stat(path).unwrap().unwrap();
        let open = same_file::Handle::from_path(dir.path().join(path)).unwrap();
        vault.check_listed_file(path, &open, listed).unwrap();

        vault.stage(path, b"new", false).unwrap();
        assert!(matches!(
            vault.check_listed_file(path, &open, listed),
            Err(Error::StaleLocal)
        ));
        assert_eq!(vault.read_bytes(path).unwrap(), b"new");
    }

    #[test]
    fn create_preserves_a_file_saved_while_the_download_was_staged() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let mut tmp = NamedTempFile::new_in(dir.path()).unwrap();
        tmp.write_all(b"download").unwrap();
        fs::write(dir.path().join("note.md"), b"edit").unwrap();

        assert!(!vault.install("note.md", tmp, true).unwrap());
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
        assert!(vault.stage("link/private.md", b"wrong", false).is_err());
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

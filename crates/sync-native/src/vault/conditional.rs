use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

mod moves;

const MERGES: &str = ".synch/merges-v1";
const REPLACEMENTS: &str = ".synch/replacements-v1/cli";

fn operation_name(id: &str) -> Result<String> {
    let uuid =
        uuid::Uuid::parse_str(id).map_err(|_| Error::Local("Invalid replacement ID".into()))?;
    Ok(format!("{REPLACEMENTS}/{uuid}"))
}

#[derive(Deserialize, Serialize)]
struct Intent {
    path: String,
    expected_hash: String,
    timestamp: i64,
    #[serde(default)]
    guarded: bool,
}

struct Replacement<'a> {
    write: &'a mut dyn FnMut(&mut fs::File) -> io::Result<()>,
    check: &'a dyn Fn() -> Result<()>,
}

fn regular_file(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(m) if m.is_file() => Ok(true),
        Ok(_) => Err(Error::Local("Invalid replacement file".into())),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut f = fs::File::create_new(path)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    Ok(())
}
fn link(source: &Path, destination: &Path) -> Result<bool> {
    match fs::hard_link(source, destination) {
        Ok(()) => {
            sync_dir(destination.parent().unwrap())?;
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn link_unavailable(error: &io::Error) -> bool {
    // Some volume drivers report unsupported links as a platform error
    // that std does not map to ErrorKind::Unsupported.
    #[cfg(windows)]
    if matches!(error.raw_os_error(), Some(1 | 50)) {
        // ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED
        return true;
    }
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::EOPNOTSUPP) {
        return true;
    }
    matches!(
        error.kind(),
        io::ErrorKind::Unsupported
            | io::ErrorKind::PermissionDenied
            | io::ErrorKind::CrossesDevices
    )
}

enum Publication<'a> {
    Linked(&'a Path),
    Moved {
        installed: bool,
        target_hash: &'a str,
    },
}

impl Publication<'_> {
    fn restore(&self, source: &Path, destination: &Path) -> Result<bool> {
        match self {
            Self::Linked(_) => link(source, destination),
            Self::Moved { .. } => moves::move_if_absent(source, destination),
        }
    }
}

impl Vault {
    // Keep deleted bytes in the vault trash. A write through an open
    // descriptor after the move must remain recoverable.
    pub(crate) fn move_checked(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        revision: sync_content::v3::Revision,
    ) -> Result<bool> {
        let source = self.target(from)?;
        let restore = to == Some(from);
        let destination = match to {
            Some(path) if !restore => self.target(path)?,
            _ => {
                let dir = self.path(".trash")?;
                if !dir.try_exists()? {
                    crate::app_data::private_dir(&dir)?;
                    sync_dir(&self.root)?;
                }
                self.path(&format!(
                    ".trash/synch-{}-{}",
                    revision.entry_id, revision.revision
                ))?
            }
        };
        // Restore only this journal's original into an absent name. A
        // concurrent save stays at the live name or in the capture.
        if restore {
            return Ok(!source.try_exists()?
                && regular_file(&destination)?
                && source::captured_hash(&destination)? == hash
                && moves::move_if_absent(&destination, &source)?
                && regular_file(&source)?
                && source::captured_hash(&source)? == hash);
        }
        if !regular_file(&source)? {
            return Ok(!source.try_exists()?
                && regular_file(&destination)?
                && source::captured_hash(&destination)? == hash);
        }
        if !moves::move_if_absent(&source, &destination)? {
            return Ok(false);
        }
        if !regular_file(&destination)? || source::captured_hash(&destination)? != hash {
            moves::move_if_absent(&destination, &source)?;
            return Ok(false);
        }
        Ok(!source.try_exists()?)
    }

    /// Called with the vault lock held before any scan can observe a missing
    /// source. A crash after installing the replacement can leave both
    /// names behind. A later editor save always wins the destination.
    pub fn recover_writes(&self) -> Result<()> {
        self.recover_downloads()?;
        self.recover_directory(MERGES)?;
        self.recover_directory(REPLACEMENTS)
    }

    fn recover_directory(&self, name: &str) -> Result<()> {
        let directory = self.path(name)?;
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_dir()
                || uuid::Uuid::parse_str(&entry.file_name().to_string_lossy()).is_err()
            {
                return Err(Error::Local("Invalid replacement staging directory".into()));
            }
            self.finish_write(&entry.path())?;
        }
        Ok(())
    }
    pub(crate) fn replacement_directory(&self) -> Result<PathBuf> {
        self.path(REPLACEMENTS)
    }
    pub(crate) fn can_replace(&self, path: &str) -> bool {
        let parent = path.rsplit_once('/').map_or("", |(parent, _)| parent);
        !self
            .unsupported_replacements
            .lock()
            .expect("replacement capability lock poisoned")
            .contains(parent)
    }
    fn disable_replace(&self, path: &str) {
        let parent = path.rsplit_once('/').map_or("", |(parent, _)| parent);
        self.unsupported_replacements
            .lock()
            .expect("replacement capability lock poisoned")
            .insert(parent.to_owned());
    }
    pub(super) fn replace_text(&self, path: &str, expected: &[u8], text: &str) -> Result<bool> {
        self.capture_and_install(
            path,
            &format!("{:x}", Sha256::digest(expected)),
            Replacement {
                write: &mut |file| file.write_all(text.as_bytes()),
                check: &|| Ok(()),
            },
            None,
            #[cfg(test)]
            None,
            #[cfg(test)]
            |_| {},
        )
    }
    pub(crate) fn replace_attachment(
        &self,
        operation: &str,
        path: &str,
        expected: &str,
        target_hash: &str,
        bytes: &[u8],
    ) -> Result<bool> {
        self.replace_streamed(operation, path, expected, target_hash, &|| Ok(()), |file| {
            file.write_all(bytes)
        })
    }

    /// The link probe can fall back to a move on a different volume.
    /// Each invocation must write the entire verified file from byte zero.
    pub(crate) fn replace_streamed(
        &self,
        operation: &str,
        path: &str,
        expected: &str,
        target_hash: &str,
        check: &dyn Fn() -> Result<()>,
        mut write: impl FnMut(&mut fs::File) -> io::Result<()>,
    ) -> Result<bool> {
        self.capture_and_install(
            path,
            expected,
            Replacement {
                write: &mut write,
                check,
            },
            Some((operation, target_hash)),
            #[cfg(test)]
            None,
            #[cfg(test)]
            |_| {},
        )
    }
    pub(crate) fn finish_replacement(&self, operation: &str) -> Result<()> {
        let op = self.path(&operation_name(operation)?)?;
        if op.try_exists()? {
            self.finish_write(&op)?;
        }
        Ok(())
    }

    fn capture_and_install(
        &self,
        path: &str,
        expected: &str,
        replacement: Replacement<'_>,
        operation: Option<(&str, &str)>,
        #[cfg(test)] capability_error: Option<io::ErrorKind>,
        #[cfg(test)] before_publish: impl Fn(&Path),
    ) -> Result<bool> {
        let target = self.target(path)?;
        match target.symlink_metadata() {
            Ok(m) if m.is_file() => (),
            Ok(_) => return Ok(false),
            Err(e) if missing(&e) => return Ok(false),
            Err(e) => return Err(e.into()),
        }
        if operation.is_none() && self.digest(path, None, || Ok(()))?.0 != expected {
            return Ok(false);
        }
        let directory = self.path(if operation.is_some() {
            REPLACEMENTS
        } else {
            MERGES
        })?;
        if !directory.try_exists()? {
            crate::app_data::private_dir(&directory)?;
            // Persist the staging hierarchy before moving the only copy.
            for parent in directory.ancestors().skip(1) {
                sync_dir(parent)?;
                if parent == self.root {
                    break;
                }
            }
        }
        let op = match operation {
            Some((id, _)) => self.path(&operation_name(id)?)?,
            None => directory.join(uuid::Uuid::new_v4().to_string()),
        };
        fs::create_dir(&op)?;
        sync_dir(&directory)?;
        let staged = op.join("replacement");
        let captured = op.join("source");
        let intent = Intent {
            path: path.into(),
            expected_hash: expected.to_owned(),
            timestamp: Local::now().timestamp(),
            guarded: true,
        };
        let mut unavailable = None;
        let install = (|| -> Result<bool> {
            // Keep an independent name until publication commits. Losing
            // "replacement" during capture must not look like a completed install.
            let pending = op.join("pending");
            // Probe before writing a potentially large download twice.
            let mut file = fs::File::create_new(&pending)?;
            let try_link = || {
                #[cfg(test)]
                if let Some(kind) = capability_error
                    && kind != io::ErrorKind::CrossesDevices
                {
                    return Err(io::Error::from(kind));
                }
                fs::hard_link(&pending, &captured)?;
                fs::hard_link(&pending, &staged)
            };
            if let Err(error) = try_link() {
                if link_unavailable(&error) {
                    unavailable = Some(error.kind());
                    return Ok(false);
                }
                return Err(error.into());
            }
            (replacement.write)(&mut file)?;
            file.sync_all()?;
            drop(file);
            let mut verified = source::Capture::open(&pending)?;
            if let Some((_, hash)) = operation
                && verified.hash(&pending)? != hash
            {
                return Err(Error::Local("Incomplete staged attachment".into()));
            }
            write_new(&op.join("intent"), &serde_json::to_vec(&intent)?)?;
            sync_dir(&op)?;
            verified.check(&captured)?;
            verified.check(&staged)?;
            (replacement.check)()?;
            let live = self.target(path)?;
            let capture = || {
                #[cfg(test)]
                if capability_error == Some(io::ErrorKind::CrossesDevices) {
                    return Err(io::ErrorKind::CrossesDevices.into());
                }
                fs::rename(live, &captured)
            };
            match capture() {
                Ok(()) => (),
                Err(e) if missing(&e) || e.kind() == io::ErrorKind::IsADirectory => {
                    return Ok(false);
                }
                Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
                    unavailable = Some(e.kind());
                    return Ok(false);
                }
                Err(e) => return Err(e.into()),
            }
            sync_dir(&op)?;
            sync_dir(target.parent().unwrap())?;
            if !captured.symlink_metadata()?.is_file()
                || source::captured_hash(&captured)? != expected
            {
                return Ok(false);
            }
            #[cfg(test)]
            before_publish(&staged);
            let destination = self.target(path)?;
            verified.check(&pending)?;
            verified.check(&staged)?;
            (replacement.check)()?;
            if !link(&staged, &destination)? {
                return Ok(false);
            }
            verified.check(&destination)?;
            verified.check(&staged)?;
            fs::remove_file(&staged)?;
            verified.check(&pending)?;
            fs::remove_file(&pending)?;
            sync_dir(&op)?;
            Ok(true)
        })();
        // Attachment captures outlive the file write. A later save through
        // an open descriptor must still be recoverable at database commit.
        if operation.is_none() || !matches!(install, Ok(true)) {
            self.finish_write(&op)?;
        }
        if let Some(reason) = unavailable {
            if let Some((_, hash)) = operation {
                return self.install_by_move(
                    &op,
                    intent,
                    hash,
                    replacement,
                    reason == io::ErrorKind::CrossesDevices,
                    #[cfg(test)]
                    before_publish,
                );
            }
            self.disable_replace(path);
        }
        install
    }
    fn restore_source(
        &self,
        source: &Path,
        intent: &Intent,
        publication: Publication<'_>,
    ) -> Result<()> {
        let installed = match publication {
            Publication::Linked(staged) => !regular_file(staged)?,
            Publication::Moved { installed, .. } => installed,
        };
        let (parent, name) = intent.path.rsplit_once('/').unwrap_or(("", &intent.path));
        if !valid_path(&intent.path) || name.is_empty() || self.forbidden(&intent.path) {
            return Err(Error::Local("Invalid merge recovery path".into()));
        }
        let target = self.resolve(&intent.path)?;
        let parent_exists = match self.resolve(parent)? {
            Some(p) => match p.symlink_metadata() {
                Ok(m) => m.is_dir(),
                Err(e) if missing(&e) => false,
                Err(e) => return Err(e.into()),
            },
            None => false,
        };
        let beside = if let Some(target) = target.filter(|_| parent_exists) {
            if !installed && publication.restore(source, &target)? {
                return Ok(());
            }
            if source.symlink_metadata()?.is_file()
                && target.try_exists()?
                && same_file::is_same_file(source, &target)?
            {
                return Ok(());
            }
            // A crash can happen between publishing the link and unlinking
            // the stage. A different owner of the destination keeps its name,
            // and the captured original gets its own conflict copy.
            let published = installed
                || match publication {
                    Publication::Linked(staged) => {
                        target.try_exists()? && same_file::is_same_file(staged, &target)?
                    }
                    Publication::Moved { target_hash, .. } => {
                        target.is_file() && source::captured_hash(&target)? == target_hash
                    }
                };
            if published && source::captured_hash(source)? == intent.expected_hash {
                return Ok(());
            }
            &intent.path
        } else {
            // An editor removed or replaced the parent after capture. Restore
            // at the vault root so the displaced edit remains accessible.
            name
        };
        let t = chrono::DateTime::from_timestamp(intent.timestamp, 0)
            .ok_or_else(|| Error::Local("Invalid merge timestamp".into()))?
            .with_timezone(&Local);
        let time = LocalTime {
            year: t.year() as u32,
            month: t.month(),
            day: t.day(),
            hour: t.hour(),
            minute: t.minute(),
            second: t.second(),
        };
        for candidate in rules::conflict_copy_names(beside, time) {
            let (dir, leaf) = candidate.rsplit_once('/').unwrap_or(("", &candidate));
            let dest = self.path(dir)?.join(leaf);
            if dest.symlink_metadata().is_ok_and(|m| m.is_symlink()) {
                continue;
            }
            if publication.restore(source, &dest)? || same_file::is_same_file(source, &dest)? {
                return Ok(());
            }
        }
        Err(Error::Local("No available conflict copy path".into()))
    }
    fn finish_write(&self, op: &Path) -> Result<()> {
        if regular_file(&op.join("move"))? {
            return self.finish_move(op);
        }
        let captured = op.join("source");
        let publication = op.join("replacement");
        let pending = op.join("pending");
        let record = op.join("intent");
        let guarded = regular_file(&pending)?;
        let marker = if guarded { &pending } else { &publication };
        // Until capture, the placeholder shares the staging inode. It can
        // be discarded even if the intent was only partially written.
        let legacy = if !regular_file(&captured)? {
            false
        } else if (guarded || regular_file(marker)?) && same_file::is_same_file(&captured, marker)?
        {
            !guarded
        } else {
            if !regular_file(&record)? {
                return Err(Error::Local("Missing replacement record".into()));
            }
            let intent: Intent = serde_json::from_reader(fs::File::open(&record)?)?;
            self.restore_source(&captured, &intent, Publication::Linked(marker))?;
            !intent.guarded
        };
        // Remove source first so a second crash cannot mistake the placeholder
        // for an editor's captured file after removing replacement.
        match fs::remove_file(captured) {
            Ok(()) => sync_dir(op)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        cleanup_staging(op, &publication, &pending, &record, legacy)
    }
}

// Only legacy writes own a lone publication name. For newer writes the
// pending link must still identify the same file before we remove it.
fn cleanup_staging(
    op: &Path,
    publication: &Path,
    pending: &Path,
    record: &Path,
    legacy: bool,
) -> Result<()> {
    if publication.symlink_metadata().is_ok_and(|m| m.is_file()) {
        let guarded = regular_file(pending)?;
        if guarded && !same_file::is_same_file(publication, pending)? {
            return Ok(());
        }
        if guarded || legacy {
            fs::remove_file(publication)?;
        }
    }
    for path in [pending, record] {
        match fs::remove_file(path) {
            Ok(()) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    // Leave any unclaimed publication in place.
    if publication.symlink_metadata().is_ok() {
        return Ok(());
    }
    fs::remove_dir(op)?;
    sync_dir(op.parent().unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hash(data: &[u8]) -> String {
        format!("{:x}", Sha256::digest(data))
    }
    #[test]
    fn checked_move_preserves_collisions_late_saves_and_deleted_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let v = Vault::new(temp.path(), temp.path()).unwrap();
        let revision = sync_content::v3::Revision {
            entry_id: "00000000-0000-4000-8000-000000000003".parse().unwrap(),
            revision: 2,
            op: sync_content::Operation::Delete,
            content_ref: None,
        };
        let from = temp.path().join("note.md");
        let to = temp.path().join("other.md");
        fs::write(&from, b"original").unwrap();
        fs::write(&to, b"occupied").unwrap();
        let expected = hash(b"original");
        let rename = |digest: &str| {
            v.move_checked("note.md", Some("other.md"), digest, revision)
                .unwrap()
        };
        assert!(!rename(&expected));
        assert_eq!(fs::read(&to).unwrap(), b"occupied");
        fs::remove_file(&to).unwrap();
        assert!(!rename(&hash(b"previous")));
        assert_eq!(fs::read(&from).unwrap(), b"original");
        let mut handle = fs::OpenOptions::new().append(true).open(&from).unwrap();
        assert!(rename(&expected));
        assert!(rename(&expected));
        for _ in 0..2 {
            assert!(
                v.move_checked("other.md", None, &expected, revision)
                    .unwrap()
            );
        }
        assert!(!to.exists());
        let capture = temp
            .path()
            .join(format!(".trash/synch-{}-2", revision.entry_id));
        assert_eq!(fs::read(&capture).unwrap(), b"original");
        assert!(
            !v.move_checked("other.md", Some("other.md"), &hash(b"wrong"), revision)
                .unwrap()
        );
        fs::write(&to, b"new occupant").unwrap();
        assert!(
            !v.move_checked("other.md", Some("other.md"), &expected, revision)
                .unwrap()
        );
        assert_eq!(fs::read(&to).unwrap(), b"new occupant");
        fs::remove_file(&to).unwrap();
        assert!(
            v.move_checked("other.md", Some("other.md"), &expected, revision)
                .unwrap()
        );
        assert_eq!(fs::read(&to).unwrap(), b"original");
        assert!(
            v.move_checked("other.md", None, &expected, revision)
                .unwrap()
        );
        // A handle opened before the rename can still change the capture.
        std::io::Write::write_all(&mut handle, b" late save").unwrap();
        drop(handle);
        let other = temp.path().join(".trash/keep");
        fs::write(&other, b"unrelated").unwrap();
        let reopened = Vault::new(temp.path(), temp.path()).unwrap();
        for _ in 0..2 {
            reopened.recover_writes().unwrap();
            assert_eq!(fs::read(&capture).unwrap(), b"original late save");
            assert!(
                !reopened
                    .move_checked("other.md", None, &expected, revision)
                    .unwrap()
            );
        }
        // User cleanup is final. Missing proof cannot authorize a replay.
        fs::remove_file(&capture).unwrap();
        reopened.recover_writes().unwrap();
        assert!(
            !reopened
                .move_checked("other.md", None, &expected, revision)
                .unwrap()
        );
        assert!(!capture.exists());
        assert_eq!(fs::read(other).unwrap(), b"unrelated");
    }

    fn staged(vault: &Vault, path: &str, captured: &[u8], expected: &[u8]) -> PathBuf {
        let op = vault
            .path(".synch/merges-v1")
            .unwrap()
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&op).unwrap();
        write_new(&op.join("source"), captured).unwrap();
        write_new(&op.join("replacement"), b"merged").unwrap();
        let intent = Intent {
            path: path.into(),
            expected_hash: format!("{:x}", Sha256::digest(expected)),
            timestamp: 100,
            guarded: false,
        };
        write_new(&op.join("intent"), &serde_json::to_vec(&intent).unwrap()).unwrap();
        op
    }
    fn markdown_files(root: &Path) -> Vec<PathBuf> {
        fs::read_dir(root)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().is_some_and(|s| s == "md"))
            .collect()
    }
    #[test]
    fn recovery_restores_a_captured_file_and_preserves_a_later_save() {
        let temp = tempfile::tempdir().unwrap();
        let v = Vault::new(temp.path(), temp.path()).unwrap();
        staged(&v, "note.md", b"old", b"old");
        v.recover_writes().unwrap();
        assert_eq!(v.read_bytes("note.md").unwrap(), b"old");
        staged(&v, "note.md", b"racing edit", b"old");
        fs::write(temp.path().join("note.md"), b"newer edit").unwrap();
        v.recover_writes().unwrap();
        v.recover_writes().unwrap();
        assert_eq!(v.read_bytes("note.md").unwrap(), b"newer edit");
        let files = markdown_files(temp.path());
        assert_eq!(files.len(), 2);
        let conflict = files.iter().find(|p| !p.ends_with("note.md")).unwrap();
        assert_eq!(fs::read(conflict).unwrap(), b"racing edit");
    }
    #[test]
    fn recovery_respects_deletion_after_install_and_survives_a_missing_parent() {
        let temp = tempfile::tempdir().unwrap();
        let v = Vault::new(temp.path(), temp.path()).unwrap();
        let op = staged(&v, "gone.md", b"old", b"old");
        fs::remove_file(op.join("replacement")).unwrap();
        staged(&v, "missing/edited.md", b"saved", b"saved");
        v.recover_writes().unwrap();
        let files = markdown_files(temp.path());
        assert_eq!(files.len(), 1);
        assert!(
            files[0]
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("edited")
        );
        assert_eq!(fs::read(&files[0]).unwrap(), b"saved");
    }
    #[test]
    fn conditional_replace_checks_the_expected_content() {
        let temp = tempfile::tempdir().unwrap();
        let v = Vault::new(temp.path(), temp.path()).unwrap();
        fs::write(temp.path().join("note.md"), b"first").unwrap();
        assert!(!v.replace_text("note.md", b"stale", "wrong").unwrap());
        assert!(v.replace_text("note.md", b"first", "merged").unwrap());
        assert_eq!(v.read_bytes("note.md").unwrap(), b"merged");
    }

    #[test]
    fn attachment_capture_retains_the_original_until_commit_and_preserves_late_writes() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let path = "video.mp4";
        let live = dir.path().join(path);
        fs::write(&live, b"original").unwrap();
        let expected = format!("{:x}", Sha256::digest(b"original"));
        let mut editor = fs::OpenOptions::new().append(true).open(&live).unwrap();
        assert!(
            vault
                .replace_attachment(&id, path, &expected, &hash(b"new"), b"new")
                .unwrap()
        );
        let folder = vault.path(&operation_name(&id).unwrap()).unwrap();
        assert_eq!(fs::read(folder.join("source")).unwrap(), b"original");
        assert_eq!(fs::read(&live).unwrap(), b"new");
        editor.write_all(b" edited").unwrap();
        drop(editor);
        vault.finish_replacement(&id).unwrap();
        vault.finish_replacement(&id).unwrap();
        vault.recover_writes().unwrap();
        assert!(!folder.exists());
        let copies: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|p| {
                rules::conflict_original(p.file_name().unwrap().to_str().unwrap()).as_deref()
                    == Some(path)
            })
            .collect();
        assert_eq!(copies.len(), 1);
        assert_eq!(fs::read(&copies[0]).unwrap(), b"original edited");
        // Neither the preserved edit nor the staging directory may sync.
        assert_eq!(vault.list().unwrap().len(), 1);
        assert_eq!(fs::read(live).unwrap(), b"new");
    }

    #[test]
    fn changed_stage_cannot_replace_the_original() {
        for change in [
            "truncate",
            "swap",
            "remove",
            "remove-pending",
            "swap-pending",
        ] {
            let dir = tempfile::tempdir().unwrap();
            let vault = Vault::new(dir.path(), dir.path()).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let path = "photo.jpg";
            let live = dir.path().join(path);
            fs::write(&live, b"original").unwrap();
            let result = vault.capture_and_install(
                path,
                &hash(b"original"),
                Replacement {
                    write: &mut |file| file.write_all(b"new"),
                    check: &|| Ok(()),
                },
                Some((&id, &hash(b"new"))),
                None,
                |stage| {
                    assert!(!live.exists());
                    match change {
                        "remove-pending" => {
                            fs::remove_file(stage.with_file_name("pending")).unwrap()
                        }
                        "swap-pending" => {
                            let pending = stage.with_file_name("pending");
                            fs::remove_file(&pending).unwrap();
                            fs::write(pending, b"alt").unwrap();
                        }
                        "truncate" => fs::write(stage, b"").unwrap(),
                        "swap" => {
                            fs::remove_file(stage).unwrap();
                            fs::write(stage, b"alt").unwrap();
                        }
                        _ => fs::remove_file(stage).unwrap(),
                    }
                },
            );
            assert!(
                matches!(result, Err(Error::StaleLocal)),
                "{change}: {result:?}"
            );
            assert_eq!(fs::read(&live).unwrap(), b"original");
            vault.recover_writes().unwrap();
            assert_eq!(fs::read(&live).unwrap(), b"original");
            let folder = vault.path(&operation_name(&id).unwrap()).unwrap();
            match change {
                "swap" => assert_eq!(fs::read(folder.join("replacement")).unwrap(), b"alt"),
                "swap-pending" => assert_eq!(fs::read(folder.join("pending")).unwrap(), b"alt"),
                "remove-pending" => {
                    assert_eq!(fs::read(folder.join("replacement")).unwrap(), b"new")
                }
                _ => assert!(!folder.exists()),
            }
        }
    }

    #[test]
    fn a_changed_attachment_cannot_be_replaced_even_after_the_live_name_was_checked() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let expected = format!("{:x}", Sha256::digest(b"before"));
        fs::write(dir.path().join("a.png"), b"just saved").unwrap();
        assert!(
            !vault
                .replace_attachment(&id, "a.png", &expected, &hash(b"new"), b"new")
                .unwrap()
        );
        assert_eq!(vault.read_bytes("a.png").unwrap(), b"just saved");
        assert!(!vault.path(&operation_name(&id).unwrap()).unwrap().exists());
        assert!(
            vault
                .replace_attachment("../outside", "a.png", &expected, &hash(b"new"), b"new")
                .is_err()
        );
    }

    #[test]
    fn attachment_recovery_respects_later_deletes_and_other_clients() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let expected = format!("{:x}", Sha256::digest(b"before"));
        let live = dir.path().join("a.png");
        fs::write(&live, b"before").unwrap();
        assert!(
            vault
                .replace_attachment(&id, "a.png", &expected, &hash(b"new"), b"new")
                .unwrap()
        );
        fs::remove_file(&live).unwrap();
        let other = vault.path(".synch/replacements-v1/obsidian").unwrap();
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("unrelated"), b"keep").unwrap();
        let interrupted = vault
            .path(&operation_name(&uuid::Uuid::new_v4().to_string()).unwrap())
            .unwrap();
        fs::rename(staged(&vault, "b.png", b"saved", b"saved"), interrupted).unwrap();
        let reopened = Vault::new(dir.path(), dir.path()).unwrap();
        reopened.recover_writes().unwrap();
        reopened.recover_writes().unwrap();
        assert_eq!(fs::read(other.join("unrelated")).unwrap(), b"keep");
        assert!(!live.exists());
        assert_eq!(reopened.read_bytes("b.png").unwrap(), b"saved");
    }

    #[cfg(unix)]
    #[test]
    fn attachment_capture_rejects_symlinks_before_moving_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), dir.path().join(".synch")).unwrap();
        let expected = format!("{:x}", Sha256::digest(b"old"));
        fs::write(dir.path().join("live.jpg"), b"old").unwrap();
        assert!(
            vault
                .replace_attachment(
                    &uuid::Uuid::new_v4().to_string(),
                    "live.jpg",
                    &expected,
                    &hash(b"new"),
                    b"new"
                )
                .is_err()
        );
        assert_eq!(vault.read_bytes("live.jpg").unwrap(), b"old");
        assert_eq!(fs::read_dir(elsewhere.path()).unwrap().count(), 0);
    }
}

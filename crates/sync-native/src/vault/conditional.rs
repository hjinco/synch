use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Deserialize, Serialize)]
struct Intent {
    path: String,
    expected_hash: String,
    timestamp: i64,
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
impl Vault {
    /// Called with the vault lock held before any scan can observe a missing
    /// merge source. A crash after installing the replacement can leave both
    /// names behind. A later editor save always wins the destination.
    pub fn recover_writes(&self) -> Result<()> {
        let directory = self.path(".synch/merges-v1")?;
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
                return Err(Error::Local("Invalid merge staging directory".into()));
            }
            self.finish_write(&entry.path())?;
        }
        Ok(())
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
        let target = self.target(path)?;
        match target.symlink_metadata() {
            Ok(m) if m.is_file() => (),
            Ok(_) => return Ok(false),
            Err(e) if missing(&e) => return Ok(false),
            Err(e) => return Err(e.into()),
        }
        if self.read_bytes(path)? != expected {
            return Ok(false);
        }
        let directory = self.path(".synch/merges-v1")?;
        if !directory.try_exists()? {
            crate::app_data::private_dir(&directory)?;
            // Persist the staging hierarchy before moving the only copy of a note.
            sync_dir(directory.parent().unwrap())?;
            sync_dir(&self.root)?;
        }
        let op = directory.join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&op)?;
        sync_dir(&directory)?;
        let staged = op.join("replacement");
        let captured = op.join("source");
        let intent = Intent {
            path: path.into(),
            expected_hash: format!("{:x}", Sha256::digest(expected)),
            timestamp: Local::now().timestamp(),
        };
        let install = (|| -> Result<bool> {
            write_new(&staged, text.as_bytes())?;
            if let Err(error) = fs::hard_link(&staged, &captured) {
                if matches!(
                    error.kind(),
                    io::ErrorKind::Unsupported
                        | io::ErrorKind::PermissionDenied
                        | io::ErrorKind::CrossesDevices
                ) {
                    self.disable_replace(path);
                    return Ok(false);
                }
                return Err(error.into());
            }
            write_new(&op.join("intent"), &serde_json::to_vec(&intent)?)?;
            sync_dir(&op)?;
            match fs::rename(self.target(path)?, &captured) {
                Ok(()) => (),
                Err(e) if missing(&e) || e.kind() == io::ErrorKind::IsADirectory => {
                    return Ok(false);
                }
                Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
                    self.disable_replace(path);
                    return Ok(false);
                }
                Err(e) => return Err(e.into()),
            }
            sync_dir(&op)?;
            sync_dir(target.parent().unwrap())?;
            if !captured.symlink_metadata()?.is_file() || fs::read(&captured)? != expected {
                return Ok(false);
            }
            if !link(&staged, &self.target(path)?)? {
                return Ok(false);
            }
            fs::remove_file(&staged)?;
            sync_dir(&op)?;
            Ok(true)
        })();
        self.finish_write(&op)?;
        install
    }
    fn restore_source(&self, source: &Path, intent: &Intent, installed: bool) -> Result<()> {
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
            if !installed && link(source, &target)? {
                return Ok(());
            }
            if source.symlink_metadata()?.is_file()
                && target.try_exists()?
                && same_file::is_same_file(source, &target)?
            {
                return Ok(());
            }
            if source.symlink_metadata()?.is_file()
                && format!("{:x}", Sha256::digest(fs::read(source)?)) == intent.expected_hash
            {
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
            if link(source, &dest)? || same_file::is_same_file(source, &dest)? {
                return Ok(());
            }
        }
        Err(Error::Local("No available conflict copy path".into()))
    }
    fn finish_write(&self, op: &Path) -> Result<()> {
        let captured = op.join("source");
        let staged = op.join("replacement");
        let installed = match staged.symlink_metadata() {
            Ok(m) if m.is_file() => false,
            Ok(_) => return Err(Error::Local("Invalid staged replacement".into())),
            Err(e) if e.kind() == io::ErrorKind::NotFound => true,
            Err(e) => return Err(e.into()),
        };
        match captured.symlink_metadata() {
            Ok(m)
                if installed || m.is_symlink() || !same_file::is_same_file(&captured, &staged)? =>
            {
                let record = op.join("intent");
                if !record.symlink_metadata()?.is_file() {
                    return Err(Error::Local("Invalid merge record".into()));
                }
                let intent: Intent = serde_json::from_reader(fs::File::open(record)?)?;
                self.restore_source(&captured, &intent, installed)?;
            }
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        // Remove source first so a second crash cannot mistake the placeholder
        // for an editor's captured file after removing replacement.
        match fs::remove_file(captured) {
            Ok(()) => sync_dir(op)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        fs::remove_dir_all(op)?;
        sync_dir(op.parent().unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
}

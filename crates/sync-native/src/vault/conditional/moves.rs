//! On volumes without hard links use the same no-clobber move as native
//! creates. Keep both files on the destination volume, with a discoverable
//! intent at the vault root even when a subdirectory is a mount point.
use super::*;

#[derive(Deserialize, Serialize)]
struct MoveIntent {
    original: Intent,
    target_hash: String,
    adjacent: bool,
}

pub(super) fn move_if_absent(from: &Path, to: &Path) -> Result<bool> {
    if to.symlink_metadata().is_ok() {
        return Ok(false);
    }
    // Never let a failed persist drop the only copy of the source.
    let mut file = tempfile::TempPath::try_from_path(from)?;
    file.disable_cleanup(true);
    match file.persist_noclobber(to) {
        Ok(()) => {
            sync_dir(to.parent().unwrap())?;
            sync_dir(from.parent().unwrap())?;
            Ok(true)
        }
        Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(e.error.into()),
    }
}

impl Vault {
    fn move_directory(&self, op: &Path, path: &str, adjacent: bool) -> Result<PathBuf> {
        if !adjacent {
            return Ok(op.to_owned());
        }
        self.target(path)?;
        let (parent, _) = path
            .rsplit_once('/')
            .ok_or_else(|| Error::Local("Missing replacement parent".into()))?;
        let id = op
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| Error::Local("Invalid replacement ID".into()))?;
        self.path(&format!("{parent}/{}", operation_name(id)?))
    }

    pub(super) fn install_by_move(
        &self,
        op: &Path,
        original: Intent,
        target_hash: &str,
        replacement: Replacement<'_>,
        adjacent: bool,
        #[cfg(test)] before_publish: impl FnOnce(&Path),
    ) -> Result<bool> {
        // The link probe can fail on the vault volume before a cross-volume
        // rename is attempted. In that case stage beside the live file too.
        #[cfg(unix)]
        let adjacent = {
            use std::os::unix::fs::MetadataExt;
            adjacent
                || self.target(&original.path)?.symlink_metadata()?.dev()
                    != op.parent().unwrap().metadata()?.dev()
        };
        let directory = self.move_directory(op, &original.path, adjacent)?;
        fs::create_dir(op)?;
        sync_dir(op.parent().unwrap())?;
        let install = (|| {
            if directory != op {
                let parent = directory.parent().unwrap();
                crate::app_data::private_dir(parent)?;
                fs::create_dir(&directory)?;
                let live = self.target(&original.path)?;
                for dir in parent.ancestors() {
                    sync_dir(dir)?;
                    if Some(dir) == live.parent() {
                        break;
                    }
                }
            }
            let record = MoveIntent {
                original,
                target_hash: target_hash.into(),
                adjacent,
            };
            // A short journal write cannot authorize moving the live file.
            write_new(&op.join("intent"), &serde_json::to_vec(&record)?)?;
            fs::rename(op.join("intent"), op.join("move"))?;
            sync_dir(op)?;

            let incoming = directory.join("incoming");
            let source = directory.join("source");
            let mut file = fs::File::create_new(&incoming)?;
            (replacement.write)(&mut file)?;
            file.sync_all()?;
            drop(file);
            let mut verified = source::Capture::open(&incoming)?;
            if verified.hash(&incoming)? != target_hash {
                return Err(Error::Local("Incomplete staged attachment".into()));
            }
            sync_dir(&directory)?;
            let intent = &record.original;
            (replacement.check)()?;
            let live = self.target(&intent.path)?;
            // If exclusive moves are unavailable too, fail before capture.
            if !regular_file(&live)? || !move_if_absent(&live, &source)? {
                return Ok(false);
            }
            if source::captured_hash(&source)? != intent.expected_hash {
                return Ok(false);
            }
            #[cfg(test)]
            before_publish(&incoming);
            let destination = self.target(&intent.path)?;
            verified.check(&incoming)?;
            (replacement.check)()?;
            if !move_if_absent(&incoming, &destination)? {
                return Ok(false);
            }
            if source::captured_hash(&destination)? != target_hash {
                return Err(Error::StaleLocal);
            }
            // A missing stage alone is not proof of publication.
            write_new(&op.join("installed"), &[])?;
            sync_dir(op)?;
            Ok(true)
        })();
        if !matches!(install, Ok(true)) {
            self.finish_write(op)?;
        }
        install
    }

    pub(super) fn finish_move(&self, op: &Path) -> Result<()> {
        let record = op.join("move");
        let intent: MoveIntent = serde_json::from_reader(fs::File::open(&record)?)?;
        let directory = self.move_directory(op, &intent.original.path, intent.adjacent)?;
        let incoming = directory.join("incoming");
        let captured = directory.join("source");
        let marker = op.join("installed");
        let installed = regular_file(&marker)?;
        if regular_file(&captured)? {
            self.restore_source(
                &captured,
                &intent.original,
                Publication::Moved {
                    installed,
                    target_hash: &intent.target_hash,
                },
            )?;
            if regular_file(&captured)? {
                fs::remove_file(&captured)?;
            }
            sync_dir(&directory)?;
        }
        if regular_file(&incoming)? {
            if source::captured_hash(&incoming)? != intent.target_hash {
                // An interrupted stage or an unrelated file. Leave it in place.
                return Ok(());
            }
            fs::remove_file(incoming)?;
        }
        if directory != op && directory.try_exists()? {
            fs::remove_dir(&directory)?;
            sync_dir(directory.parent().unwrap())?;
        }
        if installed {
            fs::remove_file(marker)?;
        }
        fs::remove_file(record)?;
        fs::remove_dir(op)?;
        sync_dir(op.parent().unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hash(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    fn replace(
        vault: &Vault,
        id: &str,
        path: &str,
        error: io::ErrorKind,
        before: impl Fn(&Path),
    ) -> Result<bool> {
        vault.capture_and_install(
            path,
            &hash(b"old"),
            Replacement {
                write: &mut |file| file.write_all(b"new"),
                check: &|| Ok(()),
            },
            Some((id, &hash(b"new"))),
            Some(error),
            before,
        )
    }

    #[test]
    fn cancelled_move_restores_the_captured_source() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let live = dir.path().join("file.bin");
        fs::write(&live, b"old").unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let result = vault.capture_and_install(
            "file.bin",
            &hash(b"old"),
            Replacement {
                write: &mut |file| file.write_all(b"new"),
                check: &|| {
                    if live.exists() {
                        Ok(())
                    } else {
                        Err(Error::closed())
                    }
                },
            },
            Some((&id, &hash(b"new"))),
            Some(io::ErrorKind::Unsupported),
            |_| {},
        );
        assert_eq!(result, Err(Error::closed()));
        assert_eq!(fs::read(live).unwrap(), b"old");
        assert!(!vault.path(&operation_name(&id).unwrap()).unwrap().exists());
    }

    #[test]
    fn unsupported_links_and_cross_device_captures_use_exclusive_moves() {
        for (path, kind) in [
            ("image.png", io::ErrorKind::Unsupported),
            ("media/image.png", io::ErrorKind::CrossesDevices),
            ("media/image.png", io::ErrorKind::PermissionDenied),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let vault = Vault::new(dir.path(), dir.path()).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let live = vault.path(path).unwrap();
            fs::create_dir_all(live.parent().unwrap()).unwrap();
            fs::write(&live, b"old").unwrap();
            let op = vault.path(&operation_name(&id).unwrap()).unwrap();
            let local = vault
                .move_directory(&op, path, kind == io::ErrorKind::CrossesDevices)
                .unwrap();
            assert!(replace(&vault, &id, path, kind, |_| {}).unwrap());
            assert_eq!(fs::read(&live).unwrap(), b"new");
            assert_eq!(fs::read(local.join("source")).unwrap(), b"old");
            assert_eq!(vault.list().unwrap().len(), 1);
            vault.finish_replacement(&id).unwrap();
            vault.recover_writes().unwrap();
            assert!(!op.exists() && !local.exists());
            assert_eq!(fs::read(&live).unwrap(), b"new");
        }
    }

    #[test]
    fn a_changed_original_or_missing_stage_rolls_back_the_move() {
        for changed in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let vault = Vault::new(dir.path(), dir.path()).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let live = dir.path().join("photo.jpg");
            let original = if changed {
                b"edited".as_slice()
            } else {
                b"old"
            };
            fs::write(&live, original).unwrap();
            let result = replace(
                &vault,
                &id,
                "photo.jpg",
                io::ErrorKind::Unsupported,
                |stage| {
                    assert!(!changed && !live.exists());
                    fs::remove_file(stage).unwrap();
                },
            );
            if changed {
                assert!(!result.unwrap());
            } else {
                assert!(matches!(result, Err(Error::StaleLocal)));
            }
            vault.recover_writes().unwrap();
            assert_eq!(fs::read(live).unwrap(), original);
            assert!(!vault.path(&operation_name(&id).unwrap()).unwrap().exists());
        }
    }

    #[test]
    fn a_racing_create_wins_and_the_displaced_file_survives() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let live = dir.path().join("photo.jpg");
        fs::write(&live, b"old").unwrap();
        assert!(
            !replace(&vault, &id, "photo.jpg", io::ErrorKind::Unsupported, |_| {
                fs::File::create_new(&live)
                    .unwrap()
                    .write_all(b"edit")
                    .unwrap();
            })
            .unwrap()
        );
        vault.recover_writes().unwrap();
        assert_eq!(fs::read(&live).unwrap(), b"edit");
        let conflict = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .contains(".sync-conflict-")
            })
            .unwrap();
        assert_eq!(fs::read(conflict).unwrap(), b"old");
    }

    #[test]
    fn interrupted_moves_recover_before_scan_and_respect_post_install_deletes() {
        for phase in ["captured", "published", "deleted", "edited"] {
            let dir = tempfile::tempdir().unwrap();
            let vault = Vault::new(dir.path(), dir.path()).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let path = "Media/photo.jpg";
            let live = vault.path(path).unwrap();
            fs::create_dir(live.parent().unwrap()).unwrap();
            fs::write(&live, b"old").unwrap();
            assert!(replace(&vault, &id, path, io::ErrorKind::CrossesDevices, |_| {}).unwrap());
            let op = vault.path(&operation_name(&id).unwrap()).unwrap();
            let local = vault.move_directory(&op, path, true).unwrap();
            match phase {
                "captured" => {
                    fs::remove_file(op.join("installed")).unwrap();
                    fs::rename(&live, local.join("incoming")).unwrap();
                }
                "published" => fs::remove_file(op.join("installed")).unwrap(),
                "deleted" => fs::remove_file(&live).unwrap(),
                _ => fs::write(local.join("source"), b"late save").unwrap(),
            }
            let reopened = Vault::new(dir.path(), dir.path()).unwrap();
            reopened.recover_writes().unwrap();
            reopened.recover_writes().unwrap();
            assert!(!op.exists() && !local.exists());
            match phase {
                "captured" => assert_eq!(fs::read(&live).unwrap(), b"old"),
                "deleted" => assert!(!live.exists()),
                _ => assert_eq!(fs::read(&live).unwrap(), b"new"),
            }
            let copies: Vec<_> = fs::read_dir(live.parent().unwrap())
                .unwrap()
                .map(|e| e.unwrap().path())
                .filter(|p| p.is_file() && p != &live)
                .collect();
            if phase == "edited" {
                assert_eq!(copies.len(), 1);
                assert_eq!(fs::read(&copies[0]).unwrap(), b"late save");
            } else {
                assert!(copies.is_empty());
            }
        }
    }
}

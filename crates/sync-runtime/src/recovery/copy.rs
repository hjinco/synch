use crate::rules::{LocalTime, available_conflict_copy};
use serde::Deserialize;
use std::cell::Cell;

#[derive(Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum PathKind {
    File,
    Folder,
}

/// Host access for one recovery copy. The host holds the bytes and the
/// staged-write identity, so a retried replay writes the same copy.
#[allow(async_fn_in_trait)]
pub trait CopyIo {
    type Error;
    /// `None` when nothing exists at `path`.
    async fn kind(&self, path: &str) -> Result<Option<PathKind>, Self::Error>;
    /// Hosts that cannot tell folders from files report `true`.
    async fn folder(&self, path: &str) -> Result<bool, Self::Error>;
    async fn file_hash(&self, path: &str) -> Result<Option<String>, Self::Error>;
    /// Writes the copy only if nothing exists at `path`.
    async fn write_copy(&self, path: &str) -> Result<bool, Self::Error>;
    async fn discard_copy(&self) -> Result<(), Self::Error>;
    fn saved(&self, path: &str) -> Result<(), Self::Error>;
}

/// Saves content with `hash` as a conflict copy beside `path`. Returns false
/// when an earlier attempt already saved the same content. A parent folder
/// that was removed or replaced by a file moves the copy to the nearest
/// remaining folder.
pub async fn save_copy<I: CopyIo>(
    io: &I,
    path: &str,
    at: LocalTime,
    hash: &str,
) -> Result<bool, I::Error> {
    let mut parts: Vec<&str> = path.split('/').collect();
    let name = parts.pop().unwrap_or_default();
    while !parts.is_empty() && !io.folder(&parts.join("/")).await? {
        parts.pop();
    }
    parts.push(name);
    let beside = parts.join("/");
    loop {
        let saved = Cell::new(false);
        let candidate = available_conflict_copy(&beside, at, &(), async |candidate: &str| {
            Ok(match io.kind(candidate).await? {
                Some(PathKind::File) => {
                    let same = io.file_hash(candidate).await?.as_deref() == Some(hash);
                    saved.set(same);
                    !same
                }
                other => other.is_some(),
            })
        })
        .await?;
        if saved.get() {
            io.discard_copy().await?;
            return Ok(false);
        }
        // Another writer can take the name between the check and the write.
        if io.write_copy(&candidate).await? {
            io.saved(&candidate)?;
            return Ok(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::{cell::RefCell, collections::HashMap};

    const AT: LocalTime = LocalTime {
        year: 2026,
        month: 1,
        day: 2,
        hour: 3,
        minute: 4,
        second: 5,
    };

    #[derive(Default)]
    struct Vault {
        files: RefCell<HashMap<String, String>>,
        folders: Vec<&'static str>,
        // A racing writer that takes the next written name first.
        race: Cell<bool>,
        discarded: Cell<bool>,
        saved: RefCell<Vec<String>>,
    }
    impl CopyIo for Vault {
        type Error = ();
        async fn kind(&self, path: &str) -> Result<Option<PathKind>, ()> {
            Ok(if self.folders.contains(&path) {
                Some(PathKind::Folder)
            } else {
                self.files.borrow().get(path).map(|_| PathKind::File)
            })
        }
        async fn folder(&self, path: &str) -> Result<bool, ()> {
            Ok(self.folders.contains(&path))
        }
        async fn file_hash(&self, path: &str) -> Result<Option<String>, ()> {
            Ok(self.files.borrow().get(path).cloned())
        }
        async fn write_copy(&self, path: &str) -> Result<bool, ()> {
            let hash = if self.race.replace(false) {
                "other"
            } else {
                "copy"
            };
            Ok(self
                .files
                .borrow_mut()
                .insert(path.into(), hash.into())
                .is_none()
                && hash == "copy")
        }
        async fn discard_copy(&self) -> Result<(), ()> {
            self.discarded.set(true);
            Ok(())
        }
        fn saved(&self, path: &str) -> Result<(), ()> {
            self.saved.borrow_mut().push(path.into());
            Ok(())
        }
    }
    fn save(vault: &Vault, path: &str) -> bool {
        save_copy(vault, path, AT, "copy")
            .now_or_never()
            .unwrap()
            .unwrap()
    }
    const NAME: &str = "a/note.sync-conflict-20260102-030405.md";

    #[test]
    fn saves_beside_the_file_and_skips_taken_names() {
        let vault = Vault {
            folders: vec!["a"],
            ..Default::default()
        };
        vault.files.borrow_mut().insert(NAME.into(), "other".into());
        assert!(save(&vault, "a/note.md"));
        assert_eq!(
            *vault.saved.borrow(),
            ["a/note.sync-conflict-20260102-030405-2.md"]
        );
    }

    #[test]
    fn recognizes_a_copy_saved_by_an_interrupted_attempt() {
        let vault = Vault {
            folders: vec!["a"],
            ..Default::default()
        };
        vault.files.borrow_mut().insert(NAME.into(), "copy".into());
        assert!(!save(&vault, "a/note.md"));
        assert!(vault.discarded.get());
        assert!(vault.saved.borrow().is_empty());
    }

    #[test]
    fn falls_back_to_the_nearest_folder_and_retries_a_lost_race() {
        let vault = Vault {
            folders: vec!["a"],
            race: Cell::new(true),
            ..Default::default()
        };
        assert!(save(&vault, "a/b/note.md"));
        assert_eq!(
            *vault.saved.borrow(),
            ["a/note.sync-conflict-20260102-030405-2.md"]
        );
    }
}

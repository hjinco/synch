#[cfg(feature = "correctness")]
use crate::replay::events::Change;
use crate::{Error, Metrics, Result, clock::Clock};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::Rc,
};
use sync_content::v3::{Id, Revision};
use sync_vault_io::{Expected, Writer};
use sync_vault_store::Stat;

#[derive(Clone, PartialEq, Eq)]
pub struct File {
    pub bytes: Rc<Vec<u8>>,
    mtime: u64,
}
impl File {
    pub fn stat(&self) -> Stat {
        Stat {
            size: self.bytes.len() as f64,
            mtime: self.mtime as f64,
        }
    }
}

pub struct Vault {
    pub files: RefCell<BTreeMap<String, File>>,
    // Like the native adapter, retain removes under the exact journal
    // revision. Captures survive a restart and never appear in a listing.
    captures: RefCell<BTreeMap<(Id, u64), File>>,
    #[cfg(feature = "correctness")]
    pub capture_next_move: Cell<bool>,
    sequence: Cell<u64>,
    pub(crate) clock: Clock,
    stats: Metrics,
}

impl Vault {
    pub fn new(clock: Clock, stats: Metrics) -> Self {
        Self {
            files: RefCell::default(),
            captures: RefCell::default(),
            #[cfg(feature = "correctness")]
            capture_next_move: Cell::default(),
            sequence: Cell::default(),
            clock,
            stats,
        }
    }
    pub fn copy_from(&self, other: &Self) {
        *self.files.borrow_mut() = other.files.borrow().clone();
        self.captures
            .borrow_mut()
            .clone_from(&other.captures.borrow());
        self.sequence.set(other.sequence.get());
    }
    // External user edits and setup only. Sync writes go through Writer.
    pub fn put(&self, path: &str, bytes: Vec<u8>) {
        #[cfg(feature = "correctness")]
        self.clock.local_change(Change::Written);
        self.sequence.update(|n| n + 1);
        self.files.borrow_mut().insert(
            path.into(),
            File {
                bytes: Rc::new(bytes),
                mtime: self.sequence.get(),
            },
        );
    }

    /// An external save within one tick of a coarse filesystem clock.
    #[cfg(feature = "correctness")]
    pub fn save_same_stat(&self, path: &str, bytes: &[u8]) -> Result<()> {
        let mut files = self.files.borrow_mut();
        let file = files
            .get_mut(path)
            .ok_or_else(|| Error::MissingFile(path.into()))?;
        if file.bytes.len() != bytes.len() {
            return Err("same-stat save changed the file size".into());
        }
        file.bytes = Rc::new(bytes.to_vec());
        self.clock.local_change(Change::SameStat);
        Ok(())
    }

    /// An editor can rename its temporary file over a destination in one
    /// step. The sync writer's own rename must still reject occupied paths.
    #[cfg(feature = "correctness")]
    pub fn replace_from(&self, temp: &str, path: &str) -> Result<()> {
        let mut files = self.files.borrow_mut();
        if temp == path || !files.contains_key(path) {
            return Err("replacement needs a distinct existing destination".into());
        }
        let file = files
            .remove(temp)
            .ok_or_else(|| Error::MissingFile(temp.into()))?;
        files.insert(path.into(), file);
        self.clock.local_change(Change::Replaced);
        Ok(())
    }
    pub fn file(&self, path: &str) -> Result<File> {
        self.files
            .borrow()
            .get(path)
            .cloned()
            .ok_or_else(|| Error::MissingFile(path.into()))
    }
    pub async fn stat(&self, path: &str) -> Option<Stat> {
        self.stats.borrow_mut().stat_calls += 1;
        self.clock.stat().await;
        self.files.borrow().get(path).map(File::stat)
    }
    async fn read_snapshot(&self, file: &File) -> Result<()> {
        let _buffer = self.clock.buffer(file.bytes.len())?;
        self.clock.disk(file.bytes.len(), false).await;
        let mut stats = self.stats.borrow_mut();
        stats.read_calls += 1;
        stats.read_bytes += file.bytes.len();
        Ok(())
    }

    // The listing and the bytes it prices must describe the same file.
    // An external save may win while the reader waits for either admission
    // or disk I/O. Never read a larger allocation under the old grant.
    pub async fn read_listed(&self, path: &str, expected: Stat) -> Result<Option<Rc<Vec<u8>>>> {
        let Some(file) = self.files.borrow().get(path).cloned() else {
            return Ok(None);
        };
        let stat = file.stat();
        if stat.size != expected.size || stat.mtime != expected.mtime {
            return Ok(None);
        }
        #[cfg(feature = "correctness")]
        self.clock.1.pause(crate::control::Boundary::Reading).await;
        self.read_snapshot(&file).await?;
        Ok((self.files.borrow().get(path) == Some(&file)).then_some(file.bytes))
    }

    pub(crate) fn has_displacement_capture(&self, mutation: Id) -> bool {
        self.captures.borrow().contains_key(&(mutation, 0))
    }

    pub async fn move_verified(
        &self,
        from: &str,
        to: Option<&str>,
        hash: &str,
        revision: Revision,
        limit: u64,
        check: impl Fn() -> Result<()>,
    ) -> Result<bool> {
        if self.protected(from)? || self.protected(to.unwrap_or(from))? {
            return Ok(false);
        }
        let key = (revision.entry_id, revision.revision);
        let restore = to == Some(from);
        let destination = to.filter(|_| !restore);
        self.stat(from).await;
        if let Some(path) = destination {
            self.stat(path).await;
        }
        // A staged displacement can restart with either name reused.
        let captured = destination.is_some()
            && revision.revision == 0
            && self.captures.borrow().contains_key(&key);
        let inspect = || {
            let original = if captured {
                self.captures.borrow().get(&key).cloned()
            } else {
                self.files.borrow().get(from).cloned()
            };
            let moved = match destination {
                Some(path) => self.files.borrow().get(path).cloned(),
                None => self.captures.borrow().get(&key).cloned(),
            };
            (original, moved)
        };
        let before = inspect();
        let (file, replay) = match &before {
            (Some(source), None) if !restore => (source, false),
            (None, Some(saved)) => (saved, !restore),
            _ => return Ok(false),
        };
        if file.bytes.len() as u64 > limit {
            return Ok(false);
        }
        // The adapters verify the captured file, restoring it on mismatch.
        // Here immutable files let us check both names at publication instead.
        self.read_snapshot(file).await?;
        if self.clock.hash(&file.bytes) != hash {
            return Ok(false);
        }
        check()?;
        if inspect() != before {
            return Ok(false);
        }
        if replay {
            return Ok(true);
        }
        self.clock.boundary(crate::Fault::WriteError).await?;
        if restore {
            let saved = self.captures.borrow_mut().remove(&key).unwrap();
            self.files.borrow_mut().insert(from.into(), saved);
            #[cfg(feature = "correctness")]
            self.clock.local_change(Change::Restored);
        } else {
            let original = if captured {
                self.captures.borrow_mut().remove(&key).unwrap()
            } else {
                self.files.borrow_mut().remove(from).unwrap()
            };
            if let Some(path) = destination {
                #[cfg(feature = "correctness")]
                if self.capture_next_move.take() {
                    self.captures.borrow_mut().insert(key, original);
                    self.clock.local_change(Change::Captured);
                    self.clock.boundary(crate::Fault::AfterWrite).await?;
                    return Ok(false);
                }
                self.files.borrow_mut().insert(path.into(), original);
                #[cfg(feature = "correctness")]
                self.clock.local_change(Change::Moved);
                #[cfg(feature = "correctness")]
                self.clock.1.published(path).await;
            } else {
                self.captures.borrow_mut().insert(key, original);
                #[cfg(feature = "correctness")]
                self.clock.local_change(Change::Captured);
            }
        }
        self.clock.boundary(crate::Fault::AfterWrite).await?;
        Ok(true)
    }

    async fn publish(&self, path: &str, bytes: &[u8], expected: Option<&[u8]>) -> Result<bool> {
        let _buffer = self.clock.buffer(bytes.len())?;
        self.clock.disk(bytes.len(), true).await;
        if self
            .files
            .borrow()
            .get(path)
            .map(|file| file.bytes.as_slice())
            != expected
        {
            #[cfg(feature = "correctness")]
            self.clock.local_change(Change::ChangedDuringWrite);
            return Ok(false);
        }
        self.clock.boundary(crate::Fault::WriteError).await?;
        self.stats.borrow_mut().vault_copy_bytes += bytes.len();
        self.put(path, bytes.to_vec());
        #[cfg(feature = "correctness")]
        self.clock.1.published(path).await;
        self.clock.boundary(crate::Fault::AfterWrite).await?;
        let mut stats = self.stats.borrow_mut();
        // A replayed completion may refer to a file published before the stop.
        if expected.is_none() {
            let now = self.clock.elapsed();
            if stats.track_creates {
                stats.complete(path, now);
            }
            if let Some(start) = stats.resumed_at.take() {
                stats.resume_to_first_file_ms = Some(now - start);
            }
        }
        stats.write_calls += 1;
        stats.written_bytes += bytes.len();
        Ok(true)
    }
}

impl Writer for Vault {
    type Error = Error;
    type Bytes = Vec<u8>;
    type Text = String;
    fn invalid(message: &str) -> Error {
        message.into()
    }
    fn protected(&self, path: &str) -> Result<bool> {
        Ok(sync_runtime::rules::forbidden(path, ".obsidian"))
    }
    fn decode(bytes: &Vec<u8>) -> Option<String> {
        String::from_utf8(bytes.clone()).ok()
    }
    async fn exists(&self, path: &str) -> Result<bool> {
        Ok(self.stat(path).await.is_some())
    }
    async fn mkdir(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn read(&self, path: &str) -> Result<Vec<u8>> {
        let file = self.file(path)?;
        self.read_snapshot(&file).await?;
        Ok(file.bytes.as_ref().clone())
    }
    async fn create(&self, path: &str, bytes: &Vec<u8>, _: &str) -> Result<Option<bool>> {
        self.publish(path, bytes, None).await.map(Some)
    }
    async fn replace(
        &self,
        path: &str,
        expected: &Expected<'_, Vec<u8>, String>,
        text: &String,
    ) -> Result<Option<bool>> {
        let old = match expected {
            Expected::Bytes(data) => data.as_slice(),
            Expected::Text(value) => value.as_bytes(),
        };
        self.publish(path, text.as_bytes(), Some(old))
            .await
            .map(Some)
    }
    async fn binary(&self, _: &str, _: &Vec<u8>) -> Result<()> {
        Err("Unexpected unconditional write".into())
    }
    async fn text(&self, _: &str, _: &String) -> Result<()> {
        Err("Unexpected unconditional write".into())
    }
    async fn rename(&self, from: &str, to: &str) -> Result<()> {
        let mut files = self.files.borrow_mut();
        if files.contains_key(to) {
            return Err("Occupied destination".into());
        }
        let file = files.remove(from).ok_or("Missing rename source")?;
        files.insert(to.into(), file);
        #[cfg(feature = "correctness")]
        self.clock.local_change(Change::Moved);
        Ok(())
    }
    async fn remove(&self, path: &str) -> Result<()> {
        self.files
            .borrow_mut()
            .remove(path)
            .ok_or("Missing removal source")?;
        #[cfg(feature = "correctness")]
        self.clock.local_change(Change::Removed);
        Ok(())
    }
}

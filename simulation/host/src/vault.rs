use crate::{Metrics, Result, clock::Clock};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::Rc,
};
use sync_vault_io::{Expected, Writer};
use sync_vault_store::Stat;

#[derive(Clone)]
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
    sequence: Cell<u64>,
    clock: Clock,
    stats: Metrics,
}

impl Vault {
    pub fn new(clock: Clock, stats: Metrics) -> Self {
        Self {
            files: RefCell::default(),
            sequence: Cell::default(),
            clock,
            stats,
        }
    }
    pub fn copy_from(&self, other: &Self) {
        *self.files.borrow_mut() = other.files.borrow().clone();
        self.sequence.set(other.sequence.get());
    }
    // External user edits and setup only. Sync writes go through Writer.
    pub fn put(&self, path: &str, bytes: Vec<u8>) {
        self.sequence.update(|n| n + 1);
        self.files.borrow_mut().insert(
            path.into(),
            File {
                bytes: Rc::new(bytes),
                mtime: self.sequence.get(),
            },
        );
    }
    pub fn file(&self, path: &str) -> Result<File> {
        self.files
            .borrow()
            .get(path)
            .cloned()
            .ok_or_else(|| "Missing file".into())
    }
    pub async fn stat(&self, path: &str) -> Option<Stat> {
        self.stats.borrow_mut().stat_calls += 1;
        self.clock.stat().await;
        self.files.borrow().get(path).map(File::stat)
    }
    async fn publish(&self, path: &str, bytes: &[u8], expected: Option<&[u8]>) -> Result<bool> {
        self.clock.disk(bytes.len(), true).await;
        if self
            .files
            .borrow()
            .get(path)
            .map(|file| file.bytes.as_slice())
            != expected
        {
            return Ok(false);
        }
        #[cfg(feature = "correctness")]
        self.clock
            .boundary(crate::harness::Fault::WriteError)
            .await?;
        self.put(path, bytes.to_vec());
        #[cfg(feature = "correctness")]
        self.clock
            .boundary(crate::harness::Fault::AfterWrite)
            .await?;
        let mut stats = self.stats.borrow_mut();
        // A replayed completion may refer to a file published before the stop.
        if expected.is_none()
            && let Some(start) = stats.resumed_at.take()
        {
            stats.resume_to_first_file_ms = Some(self.clock.elapsed() - start);
        }
        stats.write_calls += 1;
        stats.written_bytes += bytes.len();
        Ok(true)
    }
}

impl Writer for Vault {
    type Error = String;
    type Bytes = Vec<u8>;
    type Text = String;
    fn invalid(message: &str) -> String {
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
        self.clock.disk(file.bytes.len(), false).await;
        let mut stats = self.stats.borrow_mut();
        stats.read_calls += 1;
        stats.read_bytes += file.bytes.len();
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
        Ok(())
    }
    async fn remove(&self, path: &str) -> Result<()> {
        self.files
            .borrow_mut()
            .remove(path)
            .ok_or("Missing removal source")?;
        Ok(())
    }
}

use crate::vault::{Expected, Writer};
use std::rc::Rc;
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
};

#[derive(Default)]
pub(crate) struct MemoryWriter {
    pub(crate) files: Rc<RefCell<HashMap<String, Vec<u8>>>>,
    pub(crate) dirs: RefCell<Vec<String>>,
    pub(crate) text_writes: Cell<usize>,
    pub(crate) conditional: Cell<bool>,
    pub(crate) race: Cell<bool>,
    pub(crate) compare_bytes: Cell<bool>,
    pub(crate) staging: super::Gate,
}

impl Writer for MemoryWriter {
    type Error = String;
    type Bytes = Vec<u8>;
    type Text = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn protected(&self, path: &str) -> Result<bool, String> {
        Ok(path.starts_with(".settings/private/"))
    }
    fn decode(bytes: &Vec<u8>) -> Option<String> {
        String::from_utf8(bytes.clone()).ok()
    }
    async fn exists(&self, path: &str) -> Result<bool, String> {
        Ok(self.files.borrow().contains_key(path) || self.dirs.borrow().iter().any(|p| p == path))
    }
    async fn mkdir(&self, path: &str) -> Result<(), String> {
        self.dirs.borrow_mut().push(path.into());
        Ok(())
    }
    async fn read(&self, path: &str) -> Result<Vec<u8>, String> {
        Ok(self.files.borrow()[path].clone())
    }
    async fn stage_verified<'a>(
        &'a self,
        path: &'a str,
        content: &'a crate::blob::VerifiedContent<Self::Bytes>,
    ) -> Result<impl crate::vault::StagedWrite<Error = String> + 'a, String> {
        let staged = crate::vault::buffered_download(self, path, content);
        self.staging.wait().await;
        Ok(staged)
    }
    async fn binary(&self, path: &str, bytes: &Vec<u8>) -> Result<(), String> {
        self.files.borrow_mut().insert(path.into(), bytes.clone());
        Ok(())
    }
    async fn text(&self, path: &str, text: &String) -> Result<(), String> {
        self.text_writes.set(self.text_writes.get() + 1);
        self.files
            .borrow_mut()
            .insert(path.into(), text.as_bytes().to_vec());
        Ok(())
    }
    async fn rename(&self, from: &str, to: &str) -> Result<(), String> {
        let mut files = self.files.borrow_mut();
        let bytes = files.remove(from).unwrap();
        files.insert(to.into(), bytes);
        Ok(())
    }
    async fn remove(&self, path: &str) -> Result<(), String> {
        self.files.borrow_mut().remove(path).unwrap();
        Ok(())
    }
    async fn create(&self, path: &str, bytes: &Vec<u8>, _: &str) -> Result<Option<bool>, String> {
        if !self.conditional.get() {
            return Ok(None);
        }
        if self.race.replace(false) {
            self.files
                .borrow_mut()
                .insert(path.into(), b"editor".to_vec());
        }
        if self.exists(path).await? {
            return Ok(Some(false));
        }
        self.binary(path, bytes).await?;
        Ok(Some(true))
    }
    async fn replace(
        &self,
        path: &str,
        expected: &Expected<'_, Vec<u8>, String>,
        text: &String,
    ) -> Result<Option<bool>, String> {
        if !self.conditional.get() {
            return Ok(None);
        }
        if self.compare_bytes.get()
            && let Expected::Bytes(bytes) = expected
            && self.files.borrow().get(path) == Some(*bytes)
        {
            self.text(path, text).await?;
            return Ok(Some(true));
        }
        Ok(Some(false))
    }
}

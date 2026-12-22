//! In-memory host shared by vault unit tests and runtime workflow tests.
use crate::{Expected, Writer};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
};

#[derive(Default)]
pub struct MemoryWriter {
    pub files: Rc<RefCell<HashMap<String, Vec<u8>>>>,
    pub dirs: RefCell<Vec<String>>,
    pub(crate) text_writes: Cell<usize>,
    pub conditional: Cell<bool>,
    pub pause_create_probe: Cell<bool>,
    pub race: Cell<bool>,
    pub compare_bytes: Cell<bool>,
    #[cfg(test)]
    pub(crate) decline_create: Cell<bool>,
    #[cfg(test)]
    pub(crate) pause_staging: Cell<bool>,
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
    #[cfg(test)]
    async fn stage_verified<'a>(
        &'a self,
        path: &'a str,
        content: &'a sync_content::blob::VerifiedContent<Self::Bytes>,
    ) -> Result<impl crate::staging::StagedWrite<Error = String> + 'a, String> {
        let staged = crate::write::buffered_download(self, path, content);
        // Let a local edit land between preparation and publication.
        std::future::poll_fn(|cx| {
            if self.pause_staging.replace(false) {
                cx.waker().wake_by_ref();
                std::task::Poll::Pending
            } else {
                std::task::Poll::Ready(())
            }
        })
        .await;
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
    async fn create_verified_held(
        &self,
        _: &str,
        _: &Vec<u8>,
        _: &str,
        _: sync_resources::memory::Hold,
    ) -> Result<Option<bool>, String> {
        std::future::poll_fn(|cx| {
            if self.pause_create_probe.take() {
                cx.waker().wake_by_ref();
                std::task::Poll::Pending
            } else {
                std::task::Poll::Ready(Ok(None))
            }
        })
        .await
    }
    async fn create(&self, path: &str, bytes: &Vec<u8>, _: &str) -> Result<Option<bool>, String> {
        if !self.conditional.get() {
            return Ok(None);
        }
        #[cfg(test)]
        if self.decline_create.get() {
            return Ok(Some(false));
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

#[cfg(test)]
#[track_caller]
pub(crate) fn run<T>(work: impl Future<Output = T>) -> T {
    use futures_util::FutureExt;
    work.now_or_never().expect("fixture unexpectedly suspended")
}

#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) mod encrypted {
    use super::run;
    use sha2::{Digest, Sha256};
    use sync_content::{
        blob::{self, VerifiedContent},
        crypto::Cipher,
    };
    use sync_platform::native_crypto::MappedCrypto;
    use zeroize::Zeroizing;

    pub(crate) fn digest(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    pub(crate) fn verified(body: &[u8]) -> VerifiedContent<Vec<u8>> {
        let cipher = Cipher::new(MappedCrypto::default(), Zeroizing::new(vec![7; 32]));
        let encrypted = run(cipher.encrypt_blob(&body.to_vec(), "id")).unwrap();
        let expected = digest(body);
        let opened = run(blob::decrypt(
            &cipher,
            &encrypted,
            "id",
            Some(&expected),
            str::to_owned,
        ))
        .unwrap();
        let (_, verified) =
            run(opened.verify(async |bytes| Ok((digest(&bytes), bytes)), || "mismatch")).unwrap();
        verified
    }
}

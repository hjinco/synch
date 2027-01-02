//! Short-lived handoff from the local hash worker to a fresh upload.
//! The cache belongs to one attached store. It shares admission and eviction
//! with other buffers, but never shares entries with ciphertext retries.
use super::*;
use crate::crypto::JsBytes;
use std::{cell::RefCell, collections::HashMap};
use sync_platform::Bytes;
use sync_vault_store::Stat;

const MAX_BYTES: u64 = 64 << 20;

#[derive(Default)]
pub(crate) struct Uploads {
    cache: RefCell<Option<sync_resources::memory::BufferCache<JsBytes, JsValue>>>,
    reading: RefCell<HashMap<String, js_sys::Object>>,
}

impl Uploads {
    pub(crate) fn invalidate(&self, path: &str) {
        self.reading.borrow_mut().remove(path);
        if let Some(cache) = self.cache.borrow().as_ref() {
            cache.forget(path);
        }
    }

    pub(crate) fn clear(&self) {
        self.reading.borrow_mut().clear();
        self.cache.borrow_mut().take();
    }

    pub(crate) fn take(&self, path: &str, digest: [u8; 32]) -> Option<JsBytes> {
        self.cache
            .borrow()
            .as_ref()?
            .take("snapshot", path, "")
            .filter(|bytes| bytes.snapshot_sha256() == Some(digest))
    }
}

pub(super) struct Capture<'a> {
    uploads: &'a Uploads,
    path: &'a str,
    pub(super) output: js_sys::Object,
}

impl<P> Io<P> {
    pub(super) fn capture<'a>(
        &self,
        uploads: &'a Uploads,
        path: &'a str,
        size: f64,
    ) -> Option<Capture<'a>> {
        if size <= 0.
            || size > MAX_BYTES as f64
            || !self
                .host
                .unchecked_ref::<crate::platform::VaultFiles>()
                .uses_snapshot()
        {
            return None;
        }
        let output = js_sys::Object::new();
        uploads.invalidate(path);
        uploads
            .reading
            .borrow_mut()
            .insert(path.to_owned(), output.clone());
        Some(Capture {
            uploads,
            path,
            output,
        })
    }
}

impl Capture<'_> {
    fn current(&self) -> bool {
        self.uploads
            .reading
            .borrow()
            .get(self.path)
            .is_some_and(|current| js_sys::Object::is(current, &self.output))
    }

    pub(super) fn save(self, budget: &ByteBudget, hash: &str, stat: Stat) {
        if !self.current() || !stat.mtime.is_finite() {
            return;
        }
        let Ok(bytes) =
            crate::platform::get(&self.output, "bytes").and_then(crate::platform::bytes)
        else {
            return;
        };
        let Ok(digest) = sync_runtime::execution::mutation::parse_digest(hash) else {
            return;
        };
        if bytes.len() as f64 != stat.size || bytes.capacity_bytes() != bytes.len() as u64 {
            return;
        }
        let mut cache = self.uploads.cache.borrow_mut();
        if cache.is_none() {
            *cache = budget
                .create_cache(MAX_BYTES.min(budget.bulk_capacity() / 4))
                .ok();
        }
        if let Some(cache) = cache.as_ref() {
            cache.put_owned(
                "snapshot",
                self.path,
                "",
                bytes.observed(digest, stat.mtime),
            );
        }
    }
}

impl Drop for Capture<'_> {
    fn drop(&mut self) {
        if self.current() {
            self.uploads.reading.borrow_mut().remove(self.path);
        }
    }
}

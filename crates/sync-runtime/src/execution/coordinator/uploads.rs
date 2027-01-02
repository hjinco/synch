//! An upload may reuse the observed timestamp only while its path has
//! received no new file event. Lock ownership is checked independently.
use super::Coordinator;
use std::{cell::RefCell, collections::HashMap};
use sync_content::v3::Id;

#[derive(Default)]
pub(super) struct Uploads {
    paths: RefCell<HashMap<String, Id>>,
    rebuilt: RefCell<HashMap<Id, u64>>,
}

impl Coordinator {
    // A fresh mutation gets a different ID. Bound automatic repairs by the
    // entry and base instead, across drains and reconnects on this store.
    pub(crate) fn first_rebuild(&self, entry: Id, base: u64) -> bool {
        self.0.uploads.rebuilt.borrow_mut().insert(entry, base) != Some(base)
    }

    pub(crate) fn clear_rebuild(&self, entry: Id) {
        self.0.uploads.rebuilt.borrow_mut().remove(&entry);
    }

    pub(crate) fn watch_upload<'a>(&'a self, path: &'a str, upload: Id) -> UploadWatch<'a> {
        let watches = &self.0.uploads;
        watches.paths.borrow_mut().insert(path.to_owned(), upload);
        UploadWatch {
            watches,
            path,
            upload,
            mtime: None,
        }
    }

    pub(crate) fn invalidate_upload(&self, path: &str) {
        self.0.uploads.paths.borrow_mut().remove(path);
    }
}

pub(crate) struct UploadWatch<'a> {
    watches: &'a Uploads,
    path: &'a str,
    upload: Id,
    mtime: Option<f64>,
}

impl UploadWatch<'_> {
    pub(crate) fn current(&self) -> bool {
        self.watches.paths.borrow().get(self.path) == Some(&self.upload)
    }

    pub(crate) fn observed(&mut self, mtime: Option<f64>) {
        self.mtime = mtime;
    }

    pub(crate) fn mtime(&self, path: &str) -> Option<f64> {
        self.mtime.filter(|_| self.path == path && self.current())
    }
}

impl Drop for UploadWatch<'_> {
    fn drop(&mut self) {
        // A cancelled attempt must not invalidate the next one at this path.
        if self.current() {
            self.watches.paths.borrow_mut().remove(self.path);
        }
    }
}

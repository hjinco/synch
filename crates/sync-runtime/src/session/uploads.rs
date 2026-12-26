//! Successful whole-file PUTs that can be reused after an ambiguous commit.
//! This set owns no ciphertext, handles or credentials.
use std::{cell::RefCell, collections::HashSet};

#[derive(Default)]
pub(crate) struct UploadedBlobs(RefCell<HashSet<(String, String)>>);

impl UploadedBlobs {
    pub(crate) fn contains(&self, key: &(String, String)) -> bool {
        self.0.borrow().contains(key)
    }
    pub(crate) fn insert(&self, key: (String, String)) {
        self.0.borrow_mut().insert(key);
    }
    pub(crate) fn remove(&self, key: &(String, String)) {
        self.0.borrow_mut().remove(key);
    }
}

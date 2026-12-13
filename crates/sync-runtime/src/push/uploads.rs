//! A failed commit may leave the encrypted blob on the server. Keep only
//! its identity here. The content runtime owns the evictable ciphertext.
use super::workspace::UploadResult;
use std::{cell::RefCell, collections::HashSet};
use sync_content::ContentRef;

/// Local evidence for a v2 commit. A retry can rely on a previous successful
/// PUT, but both paths must still verify the current source.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PublicationProof {
    CommittedBase,
    Uploaded,
}

pub(crate) struct ReadyContent {
    pub mutation_id: String,
    pub entry_id: String,
    pub base_revision: u64,
    pub reference: ContentRef<String>,
    pub hash: String,
    pub(super) proof: PublicationProof,
}

#[allow(async_fn_in_trait)]
pub trait Transfer {
    type Error;
    fn cached(&self, vault: &str) -> bool;
    async fn verify(&self, encrypt: bool) -> Result<UploadResult, Self::Error>;
    async fn upload(&self) -> Result<UploadResult, Self::Error>;
    fn finish(&self, vault: &str, retain: bool);
}

#[derive(Default)]
pub struct Uploads(RefCell<HashSet<(String, String)>>);

impl Uploads {
    pub fn forget(&self, vault: &str, blob: &str) {
        self.0.borrow_mut().remove(&(vault.into(), blob.into()));
    }

    #[cfg(test)]
    pub(crate) async fn stage<T: Transfer>(
        &self,
        transfer: &T,
        vault: &str,
        blob: &str,
        reuse_base: bool,
        retain: bool,
    ) -> Result<UploadResult<PublicationProof>, T::Error> {
        self.stage_checked(transfer, vault, blob, reuse_base, retain, || Ok(()))
            .await
    }

    pub(super) async fn stage_checked<T: Transfer>(
        &self,
        transfer: &T,
        vault: &str,
        blob: &str,
        reuse_base: bool,
        retain: bool,
        admit: impl FnOnce() -> Result<(), T::Error>,
    ) -> Result<UploadResult<PublicationProof>, T::Error> {
        let key = (vault.to_owned(), blob.to_owned());
        let uploaded = || reuse_base || self.0.borrow().contains(&key);
        let encrypt = !uploaded() || (retain && !transfer.cached(vault));
        // Even a cache hit must read and verify the live file before commit.
        let result = match transfer.verify(encrypt).await? {
            UploadResult::Ready(()) if !uploaded() => {
                // Verification may have waited for file I/O under older rules.
                admit()?;
                transfer.upload().await?
            }
            other => other,
        };
        Ok(match result {
            UploadResult::Ready(()) => {
                let proof = if reuse_base {
                    PublicationProof::CommittedBase
                } else {
                    self.0.borrow_mut().insert(key);
                    PublicationProof::Uploaded
                };
                transfer.finish(vault, retain);
                UploadResult::Ready(proof)
            }
            UploadResult::Quota => UploadResult::Quota,
            UploadResult::TooLarge { stored_bytes } => UploadResult::TooLarge { stored_bytes },
            UploadResult::Changed { hash, sizes } => UploadResult::Changed { hash, sizes },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::cell::Cell;
    #[derive(Default)]
    struct File {
        cached: Cell<bool>,
        changed: Cell<bool>,
        fail: Cell<bool>,
        verified: Cell<usize>,
        encrypted: Cell<usize>,
        uploaded: Cell<usize>,
    }
    impl Transfer for File {
        type Error = ();
        fn cached(&self, _: &str) -> bool {
            self.cached.get()
        }
        async fn verify(&self, encrypt: bool) -> Result<UploadResult, ()> {
            self.verified.set(self.verified.get() + 1);
            if self.changed.get() {
                return Ok(UploadResult::Changed {
                    hash: "new".into(),
                    sizes: crate::push::workspace::Sizes {
                        plaintext_bytes: 1.,
                        stored_bytes: 42,
                    },
                });
            }
            if encrypt {
                self.encrypted.set(self.encrypted.get() + 1);
            }
            Ok(UploadResult::Ready(()))
        }
        async fn upload(&self) -> Result<UploadResult, ()> {
            self.uploaded.set(self.uploaded.get() + 1);
            if self.fail.get() {
                return Err(());
            }
            Ok(UploadResult::Ready(()))
        }
        fn finish(&self, _: &str, retain: bool) {
            self.cached.set(retain);
        }
    }

    #[test]
    fn retries_verify_edits_and_only_regenerate_evicted_merge_bytes() {
        for retain in [true, false] {
            let uploads = Uploads::default();
            let file = File::default();
            let stage = || {
                uploads
                    .stage(&file, "vault", "blob", false, retain)
                    .now_or_never()
                    .unwrap()
                    .unwrap()
            };
            stage();
            stage();
            assert_eq!(file.encrypted.get(), 1);
            file.cached.set(false);
            stage();
            assert_eq!(file.encrypted.get(), if retain { 2 } else { 1 });
            file.changed.set(true);
            assert!(matches!(stage(), UploadResult::Changed { .. }));
            assert_eq!(file.verified.get(), 4);
            assert_eq!(file.uploaded.get(), 1);
        }
    }

    #[test]
    fn only_successful_uploads_in_the_same_vault_can_be_reused() {
        let uploads = Uploads::default();
        let file = File::default();
        let stage = |vault: &str, reuse| {
            uploads
                .stage(&file, vault, "blob", reuse, false)
                .now_or_never()
                .unwrap()
        };
        file.fail.set(true);
        assert!(stage("one", false).is_err());
        file.fail.set(false);
        stage("one", false).unwrap();
        stage("two", false).unwrap();
        stage("one", false).unwrap();
        uploads.forget("one", "blob");
        stage("one", false).unwrap();
        stage("three", true).unwrap();
        assert_eq!(file.uploaded.get(), 4);
    }
}

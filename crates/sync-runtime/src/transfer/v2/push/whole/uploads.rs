//! A failed commit may leave the encrypted blob on the server. Keep only
//! its identity here. The content runtime owns the evictable ciphertext.
pub(crate) use crate::session::UploadedBlobs as Uploads;
use crate::transfer::v2::push::whole::admission::UploadResult;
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
    pub(in crate::transfer::v2::push) proof: PublicationProof,
}

#[allow(async_fn_in_trait)]
pub(in crate::transfer::v2::push) trait Transfer {
    type Error;
    fn cached(&self, vault: &str) -> bool;
    async fn verify(&self, encrypt: bool) -> Result<UploadResult, Self::Error>;
    async fn upload(&self) -> Result<UploadResult, Self::Error>;
    fn finish(&self, vault: &str, retain: bool);
}

/// The reservation and ciphertext stay on the file. Only a successful PUT
/// can turn this single-use request into evidence for a commit.
#[derive(Debug, PartialEq)]
pub(crate) struct PendingPut {
    key: (String, String),
    retain: bool,
}

#[derive(Debug, PartialEq)]
pub(in crate::transfer::v2::push) enum Verified {
    Reuse(PublicationProof),
    Put(PendingPut),
}

impl Uploads {
    pub(in crate::transfer::v2::push) fn forget(&self, vault: &str, blob: &str) {
        self.remove(&(vault.into(), blob.into()));
    }

    pub(in crate::transfer::v2::push) async fn prepare<T: Transfer>(
        &self,
        transfer: &T,
        vault: &str,
        blob: &str,
        reuse_base: bool,
        retain: bool,
    ) -> Result<UploadResult<Verified>, T::Error> {
        let key = (vault.to_owned(), blob.to_owned());
        let uploaded = || reuse_base || self.contains(&key);
        let encrypt = !uploaded() || (retain && !transfer.cached(vault));
        // Even a cache hit must read and verify the live file before commit.
        let verified = transfer.verify(encrypt).await?;
        let reusable = uploaded();
        Ok(verified.map_ready(|()| {
            if !reusable {
                return Verified::Put(PendingPut { key, retain });
            }
            transfer.finish(vault, retain);
            Verified::Reuse(if reuse_base {
                PublicationProof::CommittedBase
            } else {
                PublicationProof::Uploaded
            })
        }))
    }

    pub(in crate::transfer::v2::push) async fn upload<T: Transfer>(
        &self,
        transfer: &T,
        put: PendingPut,
        admit: impl FnOnce() -> Result<(), T::Error>,
    ) -> Result<UploadResult<PublicationProof>, T::Error> {
        let PendingPut { key, retain } = put;
        // Rules can change during verification or while waiting for a PUT slot.
        admit()?;
        let result = if self.contains(&key) {
            UploadResult::Ready(())
        } else {
            transfer.upload().await?
        };
        Ok(result.map_ready(|()| {
            transfer.finish(&key.0, retain);
            self.insert(key);
            PublicationProof::Uploaded
        }))
    }

    #[cfg(test)]
    pub(in crate::transfer::v2::push) async fn stage<T: Transfer>(
        &self,
        transfer: &T,
        vault: &str,
        blob: &str,
        reuse_base: bool,
        retain: bool,
    ) -> Result<UploadResult<PublicationProof>, T::Error> {
        Ok(
            match self
                .prepare(transfer, vault, blob, reuse_base, retain)
                .await?
            {
                UploadResult::Ready(Verified::Put(put)) => {
                    return self.upload(transfer, put, || Ok(())).await;
                }
                UploadResult::Ready(Verified::Reuse(proof)) => UploadResult::Ready(proof),
                UploadResult::Deferred => UploadResult::Deferred,
                UploadResult::Quota => UploadResult::Quota,
                UploadResult::Changed { hash, sizes } => UploadResult::Changed { hash, sizes },
            },
        )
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
                    sizes: sync_content::blob::WholeV2Sizes::for_upload(
                        sync_content::blob::LogicalBytes(1.),
                    ),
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
    fn cancelled_put_is_not_evidence_and_dispatch_rechecks_admission() {
        let uploads = Uploads::default();
        let file = File::default();
        let prepare = || {
            let result = uploads
                .prepare(&file, "vault", "blob", false, true)
                .now_or_never()
                .unwrap()
                .unwrap();
            let UploadResult::Ready(Verified::Put(put)) = result else {
                panic!("Preparing ciphertext must not authorize commit");
            };
            put
        };
        drop(prepare());
        let denied = uploads
            .upload(&file, prepare(), || Err(()))
            .now_or_never()
            .unwrap();
        assert_eq!(denied, Err(()));
        assert_eq!(file.uploaded.get(), 0);
        assert!(!file.cached.get());
        assert_eq!(
            uploads
                .upload(&file, prepare(), || Ok(()))
                .now_or_never()
                .unwrap(),
            Ok(UploadResult::Ready(PublicationProof::Uploaded))
        );
        assert_eq!(file.uploaded.get(), 1);
        assert!(file.cached.get());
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

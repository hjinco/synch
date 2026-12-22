use super::*;
pub(super) mod legacy;
mod space;
use crate::store::PlanIndex;
use blocks::Host;
use std::{
    fs::File,
    io::{self, Seek, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use sync_content::v3::{Block, FileDigest, plan::Index};

/// The unnamed file disappears on failure, cancellation or process exit.
/// Only the verified file is copied to a publishable path in the vault.
pub(super) struct Download {
    data: File,
    expected: FileDigest,
    index: Option<PlanIndex>,
    space: space::Space,
}

fn open(
    vault: Vault,
    path: String,
    expected: FileDigest,
    replacing: bool,
    check: &dyn Fn() -> Result<()>,
) -> Result<Download> {
    if vault.excluded(&path)? {
        return Err(Error::StaleLocal);
    }
    let (data, space) = space::Space::open(&vault, &path, expected.length, replacing, check)?;
    Ok(Download {
        data,
        space,
        expected,
        index: None,
    })
}

// Only an operation that cannot have changed the destination may defer.
// After publication starts, even a disk-full error needs normal recovery.
fn staging(error: Error) -> Error {
    match error {
        Error::StorageFull => Error::StagingFull,
        other => other,
    }
}

// Keep the local reservation outside the Send worker. Each detached
// operation also retains the permit of its own stage until the job settles.
struct Active {
    tasks: LocalTasks<Error>,
    hold: Hold,
    download: Download,
}

pub(super) async fn open_held(
    vault: Vault,
    path: String,
    expected: FileDigest,
    replacing: bool,
    tasks: LocalTasks<Error>,
    hold: Hold,
) -> Result<impl blocks::manifest::Stage<Direct>> {
    let download = blocking_read_held(&tasks, hold.clone(), move |check| {
        check()?;
        open(vault, path, expected, replacing, check).map_err(staging)
    })
    .await?;
    Ok(Active {
        tasks,
        hold,
        download,
    })
}

// The coordinator guard is local to the async caller. On cancellation,
// signal rollback and keep that guard alive until any running vault work
// has finished. A queued worker will see cancellation before touching disk.
#[derive(Default)]
struct Installation {
    cancelled: AtomicBool,
    running: Mutex<()>,
}

struct CancelOnDrop(Arc<Installation>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancelled.store(true, Ordering::Release);
        drop(self.0.running.lock());
    }
}

async fn publish_blocking(
    work: impl FnOnce(&dyn Fn() -> Result<()>) -> Result<bool> + Send + 'static,
) -> Result<bool> {
    let guard = CancelOnDrop(Arc::default());
    let state = guard.0.clone();
    blocking(move || {
        let _running = state.running.lock().unwrap();
        let check = || {
            if state.cancelled.load(Ordering::Acquire) {
                Err(Error::closed())
            } else {
                Ok(())
            }
        };
        check()?;
        work(&check)
    })
    .await
}

fn index(previous: Option<PlanIndex>, records: &[Block]) -> Result<PlanIndex> {
    let mut db = match previous {
        Some(db) => db,
        None => PlanIndex::open()?,
    };
    futures_executor::block_on(db.verified(records))?;
    Ok(db)
}

impl Download {
    fn append(mut self, bytes: &[u8]) -> Result<Self> {
        #[cfg(synch_adaptive_e2e)]
        if std::env::var("SYNCH_TEST_DISK_FULL").as_deref() == Ok("append")
            && self.data.stream_position()? > 0
        {
            // A short write to the private stage must discard this entire attempt.
            self.data.write_all(&bytes[..bytes.len() / 2])?;
            return Err(io::Error::from(io::ErrorKind::StorageFull).into());
        }
        self.data.write_all(bytes)?;
        self.space.appended(bytes.len() as u64);
        Ok(self)
    }

    fn install(
        mut self,
        vault: &Vault,
        path: &str,
        expected: Option<&str>,
        operation: &str,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<bool> {
        if self.data.metadata()?.len() != self.expected.length {
            return Err(Error::StaleLocal);
        }
        self.space
            .check(vault, path, self.expected.length, expected.is_some())
            .map_err(staging)?;
        use std::fmt::Write as _;
        let mut hash = String::with_capacity(64);
        for byte in self.expected.sha256 {
            write!(hash, "{byte:02x}").unwrap();
        }
        if let Some(previous) = expected {
            vault.replace_streamed(operation, path, previous, &hash, check, |output| {
                self.data.rewind()?;
                io::copy(&mut self.data, output)?;
                Ok(())
            })
        } else {
            vault.create_streamed(
                path,
                operation,
                &mut self.data,
                self.expected.length,
                &hash,
                check,
            )
        }
    }
}

impl blocks::manifest::Stage<Direct> for Active {
    async fn index(mut self, records: &[Block]) -> Result<Self> {
        let mut download = self.download;
        let records = records.to_vec();
        self.download = blocking_read_held(&self.tasks, self.hold.clone(), move |check| {
            check()?;
            download.index = Some(index(download.index, &records).map_err(staging)?);
            Ok(download)
        })
        .await?;
        Ok(self)
    }

    async fn append(mut self, bytes: Vec<u8>) -> Result<Self> {
        let download = self.download;
        self.download = blocking_read_held(&self.tasks, self.hold.clone(), move |check| {
            check()?;
            download.append(&bytes).map_err(staging)
        })
        .await?;
        Ok(self)
    }

    async fn publish(
        self,
        host: &Direct,
        path: &str,
        expected: Option<&str>,
        operation: Id,
        journal: impl Future<Output = Result<bool>>,
    ) -> Result<bool> {
        if !journal.await? {
            return Ok(false);
        }
        let vault = host.writer().clone();
        let path = path.to_owned();
        let expected = expected.map(str::to_owned);
        publish_blocking(move |check| {
            self.download.install(
                &vault,
                &path,
                expected.as_deref(),
                &operation.to_string(),
                check,
            )
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use sha2::{Digest, Sha256};
    use std::fs;

    const PATH: &str = "attachment.bin";
    fn operation() -> String {
        uuid::Uuid::new_v4().to_string()
    }
    fn hash(bytes: &[u8]) -> String {
        format!("{:x}", Sha256::digest(bytes))
    }

    fn vault_files_empty(path: &std::path::Path) -> bool {
        path.read_dir().unwrap().all(|entry| {
            let entry = entry.unwrap();
            entry.file_type().unwrap().is_dir() && vault_files_empty(&entry.path())
        })
    }
    async fn stage(vault: &Vault, bytes: &[u8]) -> Download {
        let mut stage = open(
            vault.clone(),
            PATH.into(),
            FileDigest::of(bytes),
            vault.file_stat(PATH).unwrap().is_some(),
            &|| Ok(()),
        )
        .unwrap();
        for chunk in bytes.chunks(1024 * 1024) {
            stage = stage.append(chunk).unwrap();
        }
        stage
    }

    #[tokio::test]
    async fn dropping_publication_waits_for_rollback_before_releasing_the_path() {
        for replace in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let vault = Vault::new(dir.path(), dir.path()).unwrap();
            let file = dir.path().join(PATH);
            if replace {
                fs::write(&file, b"old").unwrap();
            }
            let download = stage(&vault, b"new").await;
            let (ready, reached) = tokio::sync::oneshot::channel();
            let (finished, result) = std::sync::mpsc::channel();
            let worker_path = file.clone();
            let mut publication = Box::pin(publish_blocking(move |check| {
                let ready = std::cell::Cell::new(Some(ready));
                let expected = replace.then(|| hash(b"old"));
                let outcome =
                    download.install(&vault, PATH, expected.as_deref(), &operation(), &|| {
                        // For replacements, wait until the original has been captured.
                        if worker_path.exists() {
                            return check();
                        }
                        ready.take().unwrap().send(()).unwrap();
                        let deadline =
                            std::time::Instant::now() + std::time::Duration::from_secs(5);
                        while check().is_ok() {
                            assert!(std::time::Instant::now() < deadline);
                            std::thread::yield_now();
                        }
                        check()
                    });
                finished.send(outcome.clone()).unwrap();
                outcome
            }));
            tokio::select! {
                result = &mut publication => panic!("unexpected early publication: {result:?}"),
                ready = reached => ready.unwrap(),
            }
            drop(publication);
            assert_eq!(result.try_recv().unwrap(), Err(Error::closed()));
            if replace {
                assert_eq!(fs::read(file).unwrap(), b"old");
            } else {
                assert!(!file.exists());
                assert!(vault_files_empty(dir.path()));
            }
        }
    }

    #[tokio::test]
    async fn private_stage_is_discarded_and_never_overwrites_a_new_owner() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let data = vec![5; MAX_BLOCK + 1];
        let file = dir.path().join(PATH);
        let partial = open(
            vault.clone(),
            PATH.into(),
            FileDigest::of(&data),
            false,
            &|| Ok(()),
        )
        .unwrap()
        .append(&[5; 123])
        .unwrap();
        assert!(
            partial
                .install(&vault, PATH, None, &operation(), &|| Ok(()))
                .is_err()
        );
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
        let download = stage(&vault, &data).await;
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
        assert!(
            download
                .install(&vault, PATH, None, &operation(), &|| Ok(()))
                .unwrap()
        );
        assert_eq!(fs::read(&file).unwrap(), data);
        assert!(
            !stage(&vault, b"another")
                .await
                .install(&vault, PATH, None, &operation(), &|| Ok(()))
                .unwrap()
        );
        assert_eq!(fs::read(&file).unwrap(), data);
    }

    #[tokio::test]
    async fn conditional_publication_checks_both_files_and_recovers_a_late_save() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let file = dir.path().join(PATH);
        fs::write(&file, b"old").unwrap();
        let expected = hash(b"old");
        let mut corrupt = stage(&vault, b"target").await;
        corrupt.data.rewind().unwrap();
        corrupt.data.write_all(b"broken").unwrap();
        assert!(
            corrupt
                .install(&vault, PATH, Some(&expected), &operation(), &|| Ok(()))
                .is_err()
        );
        assert_eq!(fs::read(&file).unwrap(), b"old");

        let ready = stage(&vault, b"target").await;
        fs::write(&file, b"writer").unwrap();
        assert!(
            !ready
                .install(&vault, PATH, Some(&expected), &operation(), &|| Ok(()))
                .unwrap()
        );
        assert_eq!(fs::read(&file).unwrap(), b"writer");

        let mut editor = File::options().write(true).open(&file).unwrap();
        let op = operation();
        assert!(
            stage(&vault, b"target")
                .await
                .install(&vault, PATH, Some(&hash(b"writer")), &op, &|| Ok(()))
                .unwrap()
        );
        editor.write_all(b"edited").unwrap();
        drop(editor);
        vault.recover_writes().unwrap();
        vault.recover_writes().unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"target");
        assert_eq!(
            dir.path()
                .read_dir()
                .unwrap()
                .flatten()
                .filter(|p| fs::read(p.path()).is_ok_and(|b| b == b"edited"))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn cross_page_identity_conflicts_abort_staging() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let stage = stage(&vault, b"").await;
        let b = Block {
            id: operation().parse().unwrap(),
            length: 1 << 20,
            sha256: [1; 32],
        };
        let previous = index(stage.index, &[b, b]).unwrap();
        assert!(
            index(
                Some(previous),
                &[Block {
                    sha256: [2; 32],
                    ..b
                }]
            )
            .is_err()
        );
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    }
}

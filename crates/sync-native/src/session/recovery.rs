use super::*;
use chrono::{Datelike, Local, Timelike};
use content::Io;
use sync_content::blob::VerifiedContent;
use sync_runtime::{
    coordinator,
    local::events::Events,
    pull::Check,
    recovery::{PathKind, host::*},
};
use sync_vault_io::{Expected, staging::StagedWrite};
use sync_vault_store::{self as store, Op, Row, read};

pub struct Guard<'a> {
    policy: &'a Policy,
    check: Check<'a, Error>,
}
pub type Recovery<'a> = Io<Guard<'a>>;
pub struct RecoverySource;
impl application::JournalSource<Run> for RecoverySource {
    type Store = Store;
    fn owners(_: &Run, store: &Store) -> impl coordinator::Store<Error = Error> {
        store.clone()
    }
    fn open<'a>(
        self,
        _: &'a Store,
        p: &'a Policy,
        check: Check<'a, Error>,
    ) -> Result<impl Host<Error = Error> + 'a> {
        Ok(Recovery::open(p, check))
    }
}
impl<'a> Recovery<'a> {
    pub fn open(policy: &'a Policy, check: Check<'a, Error>) -> Self {
        Self {
            run: policy.host.clone(),
            context: Guard { policy, check },
        }
    }
}
impl WriteGuard<Error> for Recovery<'_> {
    fn write_check(&self) -> coordinator::Check<'_, Error> {
        self.context.check
    }
    fn invalid(s: &str) -> Error {
        invalid(s)
    }
}
impl EntryWrites<Error> for Recovery<'_> {
    async fn run(&self, op: Op) -> Result<()> {
        store::run(&self.run.store, op).await.map(drop)
    }
}
impl JournalIo<Error, Vec<u8>> for Recovery<'_> {
    async fn journal_ids(&self) -> Result<Vec<String>> {
        self.run.store.journal_ids().await
    }
    async fn journal(&self, id: &str) -> Result<Option<Stored<Vec<u8>>>> {
        self.run.store.journal(id).await
    }
    async fn put_journal(&self, j: &Stored<Vec<u8>>) -> Result<()> {
        self.run.store.put_journal(j).await
    }
    async fn remove_journal(&self, id: &str) -> Result<()> {
        self.run.store.remove_journal(id).await
    }
}
impl FileIo for Recovery<'_> {
    fn changed(&self, paths: Vec<String>) -> Error {
        Error::FilesChanged(paths)
    }
    fn is_changed(&self, e: &Error) -> bool {
        matches!(e, Error::FilesChanged(_))
    }
    fn local_time(&self, ms: f64) -> Result<sync_runtime::rules::LocalTime> {
        let t = chrono::DateTime::from_timestamp_millis(ms as i64)
            .ok_or_else(|| invalid("Invalid journal time"))?
            .with_timezone(&Local);
        Ok(sync_runtime::rules::LocalTime {
            year: t.year() as u32,
            month: t.month(),
            day: t.day(),
            hour: t.hour(),
            minute: t.minute(),
            second: t.second(),
        })
    }
    async fn kind(&self, path: &str) -> Result<Option<PathKind>> {
        let vault = self.run.vault.clone();
        let path = path.to_owned();
        blocking(move || match vault.path(&path)?.symlink_metadata() {
            Ok(m) if m.is_dir() => Ok(Some(PathKind::Folder)),
            Ok(m) if m.is_file() => Ok(Some(PathKind::File)),
            Ok(_) => Err(invalid("Unsupported vault file")),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                Ok(None)
            }
            Err(e) => Err(e.into()),
        })
        .await
    }
    async fn folder(&self, path: &str) -> Result<bool> {
        Ok(matches!(self.kind(path).await?, Some(PathKind::Folder)))
    }
    async fn stage_verified<'a>(
        &'a self,
        path: &'a str,
        content: &'a VerifiedContent<Vec<u8>>,
    ) -> Result<impl StagedWrite<Error = Error> + 'a> {
        sync_vault_io::Writer::stage_verified(&self.run.vault, path, content).await
    }
    async fn write_if_absent(&self, p: &str, b: &Vec<u8>, op: &str) -> Result<bool> {
        sync_vault_io::create(&self.run.vault, p, b, op).await
    }
    fn creates_atomically(&self) -> bool {
        true
    }
    async fn replace_attachment(
        &self,
        operation: &str,
        path: &str,
        expected: &str,
        target: &str,
        content: &VerifiedContent<Vec<u8>>,
        _reservation: &Self::Reservation,
    ) -> Result<bool> {
        let vault = self.run.vault.clone();
        let operation = operation.to_owned();
        let path = path.to_owned();
        let expected = expected.to_owned();
        let target = target.to_owned();
        let bytes = content.bytes().clone();
        blocking(move || vault.replace_attachment(&operation, &path, &expected, &target, &bytes))
            .await
    }
    async fn finish_replacement(&self, operation: &str, _limit: Option<u32>) -> Result<()> {
        let vault = self.run.vault.clone();
        let operation = operation.to_owned();
        blocking(move || vault.finish_replacement(&operation)).await
    }
    async fn replace_if_unchanged(&self, p: &str, e: &Vec<u8>, b: &Vec<u8>) -> Result<bool> {
        sync_vault_io::replace(&self.run.vault, p, Expected::Bytes(e), b).await
    }
    async fn write(&self, p: &str, b: &Vec<u8>) -> Result<()> {
        sync_vault_io::write(&self.run.vault, p, b).await
    }
    async fn rename(&self, a: &str, b: &str) -> Result<()> {
        sync_vault_io::rename(&self.run.vault, a, b).await
    }
    async fn discard_staged(&self, _: &str) -> Result<()> {
        Ok(())
    } // Atomic create owns and cleans its temporary handle.
    async fn restore_files(&self) -> Result<()> {
        let vault = self.run.vault.clone();
        blocking(move || vault.recover_writes()).await
    }
    fn conflict(&self, e: &Conflict<'_>) -> Result<()> {
        eprintln!(
            "Conflict in {}. Saved {}.",
            e.original_path, e.conflict_path
        );
        Ok(())
    }
    fn uuid(&self) -> Result<String> {
        Ok(uuid::Uuid::new_v4().to_string())
    }
    fn now(&self) -> f64 {
        local::now()
    }
}
impl BlobIo for Recovery<'_> {
    type Crypto = Crypto;
    fn cipher(&self) -> &Cipher<Crypto> {
        &self.run.cipher
    }
    async fn cached(&self, id: &str) -> Result<Option<(Option<String>, Vec<u8>)>> {
        self.run.store.cached(id).await
    }
    async fn cache(&self, id: &str, hash: &str, b: &Vec<u8>, entry: &str) -> Result<()> {
        self.run.store.cache(id, hash, b, entry, local::now()).await
    }
}
impl Host for Recovery<'_> {
    async fn reserve_exclusive(&self) -> Result<Self::Reservation> {
        self.run.live.budget.request_replay().await
    }
    async fn excluded(&self, p: &str) -> Result<bool> {
        let vault = self.run.vault.clone();
        let path = p.to_owned();
        Ok(blocking(move || vault.excluded(&path)).await?
            || self.context.policy.excludes_recovery(p).await?)
    }
    async fn local_at(&self, p: &str) -> Result<Option<Row>> {
        self.run.local_io().local_at(p).await
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output> {
        self.run.local_io().query(q).await
    }
    fn queued(&self) -> Result<()> {
        self.run.engine.local_changed(&self.run)
    }
}

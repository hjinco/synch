use super::*;
use crate::store::Store;
use content::{Download, Io};
use recovery::Recovery;
use sync_runtime::{
    FileStatus,
    application::pull::{PullFiles, PullPlatform},
    coordinator::Coordinator,
    pull::{
        self,
        payload::{Payload, PreparedSlot},
        *,
    },
    realtime,
};
use sync_vault_io::Writer;
pub struct Pull {
    pub(super) run: Run,
    pub(super) socket: Socket,
}
pub struct Target {
    policy: Policy,
    slot: PreparedSlot<Download>,
}
impl PullPlatform for Pull {
    type Error = Error;
    type Run = Run;
    type Store = Store;
    type Content = Download;
    type Target = Target;
    fn socket(&self) -> &Socket {
        &self.socket
    }
    fn options(&self) -> Options {
        Options {
            capture_replacements: true,
            ..Options::new(true, true, None, None)
        }
    }
    async fn authorize(&self) -> Result<String> {
        self.run.access.token().await?;
        Ok(self.run.access.vault.clone())
    }
    async fn list(&self, q: &Request) -> Result<Page> {
        Ok(serde_json::from_value(
            self.socket
                .request(realtime::Request::States, serde_json::to_value(q)?)
                .await?,
        )?)
    }
    async fn metadata(
        &self,
        envelope: &str,
        c: &sync_runtime::mutation::Context<'_>,
    ) -> Result<Metadata> {
        self.run
            .cipher
            .decrypt_metadata(envelope, c)
            .await
            .map_err(cipher_error)
    }
    fn content(&self, f: &PullFiles<Run>, vault: String) -> Result<Download> {
        Ok(Io {
            context: content::DownloadContext {
                vault,
                downloads: self
                    .run
                    .live
                    .pull_downloads(&self.socket, f.policy.clone())?,
            },
            run: self.run.clone(),
        })
    }
    async fn recover(&self, f: &PullFiles<Run>, c: &Coordinator) -> Result<()> {
        self.run
            .live
            .replay_writes(&f.policy, RecoverySource, f.store.clone(), c.clone())
            .await
    }
    fn local_events(
        &self,
        _: &PullFiles<Run>,
    ) -> Result<impl sync_runtime::local::events::Events<Error = Error>> {
        Ok(self.run.local_io())
    }
    fn target(&self, f: &PullFiles<Run>, slot: PreparedSlot<Download>) -> Target {
        Target {
            policy: f.policy.clone(),
            slot,
        }
    }
    async fn hidden(&self, p: &str) -> Result<bool> {
        let vault = self.run.vault.clone();
        let path = p.to_owned();
        blocking(move || vault.excluded(&path)).await
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        let vault = self.run.vault.clone();
        let a = a.to_owned();
        let b = b.to_owned();
        blocking(move || vault.same(&a, &b)).await
    }
    async fn exists(&self, p: &str) -> Result<bool> {
        self.run.vault.exists(p).await
    }
    fn local_time(&self) -> Result<sync_runtime::rules::LocalTime> {
        Ok(crate::vault::local_time())
    }
    fn utc_time(timestamp: f64) -> Result<sync_runtime::rules::LocalTime> {
        use chrono::{DateTime, Datelike, Timelike};
        let error = || invalid("Invalid conflict copy timestamp");
        if !timestamp.is_finite() {
            return Err(error());
        }
        let t = DateTime::from_timestamp_millis(timestamp as i64).ok_or_else(error)?;
        Ok(sync_runtime::rules::LocalTime {
            year: t.year().try_into().map_err(|_| error())?,
            month: t.month(),
            day: t.day(),
            hour: t.hour(),
            minute: t.minute(),
            second: t.second(),
        })
    }
    fn conflict_policy(&self) -> Result<Option<String>> {
        Ok(None)
    }
    fn rollback(&self, e: Rollback<'_>) -> Result<()> {
        if let Some(o) = &self.run.observer {
            o.conflict();
        }
        eprintln!(
            "Rollback rejected for {}: r{} to r{}",
            e.path, e.local_revision, e.remote_revision
        );
        Ok(())
    }
    fn failed(&self, f: &FileEvent, reason: &str) -> Result<()> {
        eprintln!("Could not apply {}: {reason}", f.path);
        Ok(())
    }
    fn behind(&self) -> Error {
        Error::History
    }
    fn waiting(&self, ids: &[String]) -> Error {
        Error::Dependencies(ids.to_vec())
    }
    fn stale(&self) -> Error {
        Error::StaleLocal
    }
    fn local_failure(&self, _: &Run, e: &Error) -> LocalFailure {
        match e {
            Error::FilesChanged(_) => LocalFailure::FilesChanged,
            Error::StaleLocal => LocalFailure::Stale,
            _ => LocalFailure::Other,
        }
    }
    fn changed_paths(&self, e: &Error) -> Result<Vec<String>> {
        match e {
            Error::FilesChanged(p) => Ok(p.clone()),
            _ => Err(e.clone()),
        }
    }
    fn queued(&self, run: &Run) -> Result<()> {
        run.engine.local_changed(run)
    }
}
impl Apply for Target {
    type Error = Error;
    type Tables = Store;
    type Content = Download;
    type Recovery<'a> = Recovery<'a>;
    fn tables(&self) -> &Store {
        &self.policy.host.store
    }
    fn recovery_host<'a>(&'a self, check: Check<'a, Error>) -> Result<Recovery<'a>> {
        Ok(Recovery::open(&self.policy, check))
    }
    fn payload(&self, _: &str) -> Result<Rc<Payload<Download>>> {
        self.slot.payload()
    }
    async fn hidden(&self, p: &str) -> Result<bool> {
        let vault = self.policy.host.vault.clone();
        let path = p.to_owned();
        blocking(move || vault.excluded(&path)).await
    }
    async fn hash(&self, p: &str) -> Result<Option<String>> {
        self.slot.hash(p).await
    }
    async fn remove(&self, p: &str) -> Result<bool> {
        sync_vault_io::remove(&self.policy.host.vault, p).await
    }
    async fn move_file(&self, a: &str, b: &str) -> Result<()> {
        sync_vault_io::rename(&self.policy.host.vault, a, b).await
    }
    async fn respell(&self, a: &str, b: &str) -> Result<()> {
        sync_vault_io::respell(&self.policy.host.vault, a, b).await
    }
    async fn only_child(&self, p: &str) -> Result<bool> {
        let vault = self.policy.host.vault.clone();
        let path = p.to_owned();
        blocking(move || {
            let path = vault.path(&path)?.canonicalize()?;
            let mut siblings = path
                .parent()
                .ok_or_else(|| invalid("Missing parent"))?
                .read_dir()?;
            Ok(siblings
                .next()
                .transpose()?
                .is_some_and(|f| f.path() == path)
                && siblings.next().transpose()?.is_none())
        })
        .await
    }
    async fn cleanup(&self, id: &str) -> Result<()> {
        self.policy.host.store.remove_journal(id).await
    }
    async fn conflict_copy(&self, p: &str) -> Result<bool> {
        self.slot
            .create_conflict_copy(p, &self.policy.host.vault)
            .await
    }
    async fn install(&self, id: &str, expected: &DiskExpectation) -> Result<bool> {
        self.slot
            .install(id, expected, &self.policy.host.vault)
            .await
    }
    fn destination(&self, id: &str) -> Result<ExpectedFile> {
        self.slot.destination(id)
    }
    fn event_gate(&self) -> &sync_runtime::local::events::EventGate {
        self.policy.host.engine.event_gate()
    }
    fn writable(&self, p: &str) -> Result<()> {
        sync_vault_io::writable(&self.policy.host.vault, p)
    }
    fn event(&self, file: &FileEvent, status: FileStatus<'_>) -> Result<()> {
        if let Some(observer) = &self.policy.host.observer {
            observer.file(&file.path, status);
        }
        Ok(())
    }
    fn conflict(&self, e: &pull::Conflict) -> Result<()> {
        if let Some(o) = &self.policy.host.observer {
            o.conflict();
        }
        eprintln!("Conflict in {}: {}", e.original_path, e.reason);
        Ok(())
    }
    fn changed(&self, p: Vec<String>) -> Error {
        Error::FilesChanged(p)
    }
    fn notification_error(&self, e: Error, _: Error) -> Error {
        e
    }
    fn invalidate(&self) {
        self.policy.host.live.invalidate_replay(&self.policy)
    }
    fn queued(&self) -> Result<()> {
        self.policy.host.engine.local_changed(&self.policy.host)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn durable_conflict_names_use_the_mutation_utc_date() {
        for (ms, expected) in [
            (0., "note.sync-conflict-19700101-000000.md"),
            (-1., "note.sync-conflict-19691231-235959.md"),
            (1_709_251_199_999., "note.sync-conflict-20240229-235959.md"),
        ] {
            let time = Pull::utc_time(ms).unwrap();
            let name = sync_runtime::rules::conflict_copy_names("note.md", time)
                .next()
                .unwrap();
            assert_eq!(name, expected);
        }
        assert!(Pull::utc_time(f64::NAN).is_err());
    }
}

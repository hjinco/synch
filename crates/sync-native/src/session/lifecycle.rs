use super::*;
use application::{ApplicationHost, AuxiliaryHost, CommandHost, Handshake, SessionHost};
use std::time::Duration;
use sync_runtime::{
    push::blocked::Changes,
    realtime::Storage,
    scheduler::{
        connection::{Host, Listener, ListenerHost},
        errors::{FailureHost, Kind, Stopped},
    },
};
use tokio::sync::watch::Receiver;

impl SessionHost<Socket> for Run {
    type Abort = Cancellation;
    fn invalidate_stages(&self) {
        if let Some(queue) = &self.live.stages {
            queue.invalidate();
        }
    }
    fn close_stages(&self) {
        if let Some(queue) = &self.live.stages {
            queue.close();
        }
    }
    fn lifetimes(&self) -> &connection::Lifetimes<Socket, Cancellation> {
        &self.live.connections
    }
}
type Signal = Receiver<bool>;
pub struct Credentials {
    handshake: Handshake<Store, Signal>,
    token: Zeroizing<String>,
}
impl Run {
    async fn open_socket(
        &self,
        token: &str,
        cursor: u64,
        mut signal: Signal,
        events: Listener<Run>,
    ) -> Result<Socket> {
        let open = Socket::open(
            self.access.clone(),
            self.store.app_data(),
            token,
            cursor,
            events,
            self.tasks.clone(),
        );
        tokio::select! {
            biased;
            _ = signal.wait_for(|aborted| *aborted) => Err(Error::closed()),
            result = open => result,
        }
    }
}
impl Host for Run {
    type Error = Error;
    type Socket = Socket;
    type Credentials = Credentials;
    fn invalid(s: &'static str) -> Error {
        invalid(s)
    }
    async fn credentials(&self) -> Result<Credentials> {
        let handshake = self.engine.handshake(|| self.live.connections.signal())?;
        let token = self.access.token().await?;
        Ok(Credentials { handshake, token })
    }
    async fn cursor(&self, c: &Credentials) -> Result<u64> {
        c.handshake.cursor().await
    }
    async fn open(&self, c: Credentials, cursor: u64) -> Result<Socket> {
        let events = c.handshake.listener(self.clone(), ());
        let socket = self
            .open_socket(&c.token, cursor, c.handshake.signal, events)
            .await?;
        if let Some(observer) = &self.observer {
            observer.connected(socket.policy(), connection::Socket::cursor(&socket)?);
        }
        Ok(socket)
    }
    fn abort(&self) {
        self.live.connections.cancel_auto()
    }
    fn mismatch(&self, _: &str) -> Error {
        Error::History
    }
    fn state(&self, name: &str) -> Result<()> {
        if self.watcher.borrow().is_some() {
            println!("status: {name}");
        }
        Ok(())
    }
    fn storage(&self, _: Option<&Socket>) -> Result<()> {
        Ok(())
    }
    fn availability(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn reset_presence(&self) -> Result<()> {
        Ok(())
    }
    async fn unblock(&self, s: &Socket, c: &Changes) -> Result<()> {
        self.engine
            .unblock(self, s, c, |store| (store.clone(), s.file_limit()))
            .await
    }
    fn notify_blocked(&self) -> Result<()> {
        Ok(())
    }
    async fn newly_included(&self) -> Result<bool> {
        self.engine.newly_included(self).await
    }
    fn scheduled(&self) -> Result<()> {
        self.engine.scheduled(self)
    }
    fn ready(&self) -> Result<()> {
        let run = self.clone();
        self.spawn(async move { run.engine.connected(&run).await });
        Ok(())
    }
}
impl ListenerHost for Run {
    type Vault = ();
    fn listener_state(&self) -> connection::ListenerState<'_, Socket> {
        self.engine.listener_state()
    }
    fn unavailable_close(&self, code: u16, reason: &str, _: &()) -> Result<Option<Error>> {
        Ok(
            (code == 4403 && !sync_runtime::realtime::paused(code, reason)).then(|| {
                Error::Remote {
                    code: "vault_access_revoked".into(),
                    message: reason.to_owned(),
                    status: None,
                    realtime: true,
                }
            }),
        )
    }
    fn request_pull(&self) {
        let run = self.clone();
        self.spawn(async move { run.engine.request_pull(&run).await })
    }
    fn update_storage(&self, _: &Storage) -> Result<()> {
        Ok(())
    }
    fn apply_policy(&self) {
        let run = self.clone();
        self.spawn(async move { run.engine.apply_policy(&run).await })
    }
    fn presence(&self, _: &serde_json::Value) -> Result<()> {
        Ok(())
    }
    fn cleared(&self, _: &str) -> Result<()> {
        Ok(())
    }
}
impl AuxiliaryHost<Socket> for Run {
    type Token = Zeroizing<String>;
    async fn token(&self) -> Result<Self::Token> {
        self.access.token().await
    }
    async fn open_isolated(
        &self,
        t: Self::Token,
        cursor: u64,
        s: Signal,
        events: Rc<connection::Events<Socket>>,
    ) -> Result<Socket> {
        self.open_socket(&t, cursor, s, Listener::Isolated(events))
            .await
    }
}
impl scheduler::Clock for Run {
    fn schedule(&self, tick: scheduler::Tick) -> scheduler::CancelTimer {
        let (handle, reg) = AbortHandle::new_pair();
        let weak = Rc::downgrade(&self.0);
        self.tasks.spawn(async move {
            let _ = Abortable::new(
                async {
                    loop {
                        tokio::time::sleep(Duration::from_secs_f64(tick.delay() / 1000.)).await;
                        let Some(session) = weak.upgrade() else { break };
                        let run = Run(session);
                        // Cancellation disarms later timer firings. It must not cancel a
                        // handler that is already writing a file or committing a cursor.
                        let t = tick.clone();
                        let engine = run.engine.clone();
                        let host = run.clone();
                        run.spawn(async move { engine.tick(&host, t).await });
                        if !tick.repeats() {
                            break;
                        }
                    }
                },
                reg,
            )
            .await;
        });
        Box::new(move || handle.abort())
    }
}
impl scheduler::Control for Run {
    fn defer(&self) -> bool {
        self.observer.as_ref().is_some_and(|o| o.defer())
    }
    type Error = Error;
    fn scheduled(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn idle(&self) -> Result<()> {
        Ok(())
    }
    fn polling(&self) -> bool {
        self.watcher.borrow().is_some()
    }
    fn ready_to_poll(&self) -> bool {
        self.engine.active()
    }

    fn changed(&self) {
        if let Err(e) = self.engine.local_changed(self) {
            self.scan_error(e)
        }
    }
    fn scan_error(&self, e: Error) {
        eprintln!("Scan failed: {e}");
        self.last_error.replace(Some(e));
    }
}
impl scheduler::Runtime for Run {
    fn retry(&self, r: scheduler::Retry) -> Result<()> {
        eprintln!("Retrying sync in {:.1}s", r.delay_ms / 1000.);
        Ok(())
    }
}
impl FailureHost<Error> for Run {
    fn classify(&self, e: &Error) -> Result<Option<Kind>> {
        Ok(e.kind())
    }
    fn stop_active(&self) -> Result<bool> {
        self.engine.stop_if_active(self)
    }
    fn surface(&self, e: &Error) -> Result<()> {
        eprintln!("Sync failed: {e}");
        self.last_error.replace(Some(e.clone()));
        Ok(())
    }
    fn stopped(&self, r: Stopped<'_, Error>) -> Result<()> {
        let e = match r {
            Stopped::Error(_, e) => e.clone(),
            Stopped::Quota => invalid("Remote vault storage quota exceeded"),
        };
        self.terminal.send_replace(Some(e));
        Ok(())
    }
    fn unavailable(&self, e: &Error) -> Result<()> {
        self.surface(e)
    }
}
impl ApplicationHost<Socket> for Run {
    fn register_events(&self) -> Result<()> {
        self.watch_files()
    }
    async fn failure(&self, e: Error, _: &'static str) -> Result<()> {
        self.surface(&e)
    }
    fn can_sync(&self) -> bool {
        self.terminal.borrow().is_none() && !self.engine.disposed()
    }
    fn scan_io(&self) -> impl sync_runtime::operations::ScanHost<Error = Error> + '_ {
        self.clone()
    }
    fn report(&self, _: application::Event<'_>) -> Result<()> {
        Ok(())
    }
}
impl CommandHost<Socket> for Run {
    type Executor = LocalTasks<Error>;
    fn transfers(&self) -> sync_resources::transfer::Driver<Self::Executor> {
        self.live.transfers.clone()
    }
    async fn close_store(_: Store) -> Result<()> {
        Ok(())
    }
    fn release(&self) -> impl AsyncFnOnce() -> Result<()> + use<> {
        async || Ok(())
    }
}
impl Run {
    pub async fn synchronize(self) -> Result<()> {
        let result = application::sync_once(self.clone(), |s| {
            println!(
                "Scanned {} files ({} to upload, {} to delete).",
                s.files_scanned, s.files_queued_for_upsert, s.files_queued_for_delete
            );
            #[cfg(synch_fixed_e2e)]
            if std::env::var_os("SYNCH_TEST_OFFLINE_SCAN").is_some() {
                return Err(invalid("Stopped before connecting"));
            }
            Ok(())
        })
        .await;
        #[cfg(synch_fixed_e2e)]
        self.report_fixed().await?;
        let result = result?;
        if !result.complete {
            return Err(self
                .terminal
                .borrow()
                .clone()
                .or_else(|| self.last_error.take())
                .unwrap_or_else(|| invalid("Sync did not complete")));
        }
        let (progress, _) = self.store.progress()?;
        println!(
            "Sync complete ({}/{} entries).",
            progress.completed_entries, progress.total_entries
        );
        Ok(())
    }
    pub fn check_errors(&self) -> Result<()> {
        match self
            .terminal
            .borrow()
            .clone()
            .or_else(|| self.last_error.borrow().clone())
        {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
    pub async fn dispose(self, drain: bool) -> Result<()> {
        self.watcher.take();
        self.engine
            .clone()
            .dispose(
                self.clone(),
                self.live.transfers.clone(),
                drain,
                async |_| Ok(()),
                async || Ok(()),
            )
            .await
    }
    pub async fn pull(self) -> Result<()> {
        let result = async { self.pull_only()?.await }.await;
        #[cfg(synch_fixed_e2e)]
        let probe = self.clone();
        let closed = self.dispose(false).await;
        #[cfg(synch_fixed_e2e)]
        probe.report_fixed().await?;
        result.and(closed)?;
        println!("Pull complete.");
        Ok(())
    }
    pub async fn watch(self, stop: impl Future<Output = ()>) -> Result<()> {
        let mut reason = self.terminal.subscribe();
        let result = async {
            self.engine.start_watching(&self).await?;
            println!("Watching for changes. Press Ctrl+C to stop.");
            tokio::select! {
                _ = stop => Ok(()),
                reason = reason.wait_for(Option::is_some) => {
                    Err(reason.map_err(|_| Error::closed())?.clone().ok_or_else(Error::closed)?)
                }
            }
        }
        .await;
        self.watcher.take();
        let stopped = self.engine.stop_watching(&self).await;
        let closed = self.dispose(true).await;
        result.and(stopped).and(closed)
    }
}

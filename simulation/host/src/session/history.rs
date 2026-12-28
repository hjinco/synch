//! Route history through the same isolated or shared session as the clients.
//! The API worker sees only identifiers, ciphertext and version selectors.
use super::{Device, Error, Result, Socket, connection};
use futures_util::future::LocalBoxFuture;
use serde_json::Value;
use std::rc::Rc;
use sync_content::Context;
use sync_protocol::realtime::{Request, SyncProtocol};
use sync_runtime::{
    driver::connection::{ListenerHost, Socket as _},
    history::{self, Entry, Errors, Recovery, Version},
    transfer::{AuxiliaryHost, PullMode, v3},
};

impl AuxiliaryHost<Socket> for Device {
    type Token = ();
    async fn token(&self) -> Result<()> {
        self.budget.check()
    }

    async fn open_isolated(
        &self,
        _: (),
        _: u64,
        _: (),
        _: Rc<connection::Events<Socket>>,
    ) -> Result<Socket> {
        let auth = self.session.engine.handshake(|| ())?;
        Ok(Socket(self.link_with_cursor(auth, self.remote_cursor())))
    }
}

impl Errors for Device {
    type Error = Error;
    fn invalid(message: &str) -> Error {
        message.into()
    }
}

impl history::Stored for Device {
    fn tables(&self) -> &impl sync_vault_store::Tables<Error: Into<Error>> {
        &self.store
    }

    async fn rebind(&self, _: &str, _: Context<'_>, _: Context<'_>) -> Result<String> {
        Err("Unexpected V2 restore on a V3 session".into())
    }
}

pub struct HistorySession {
    device: Device,
    socket: Socket,
}

impl history::Sessions for Device {
    type Error = Error;
    type Session = HistorySession;
    async fn with_session<T>(
        &self,
        work: impl AsyncFnOnce(HistorySession) -> Result<T>,
    ) -> Result<T> {
        // Keep the nested socket queue and restore off the local activity
        // future's stack in unoptimized test builds.
        Box::pin(self.with_history(async |socket| {
            Box::pin(work(HistorySession {
                device: self.clone(),
                socket,
            }))
            .await
        }))
        .await
    }
}

impl Errors for HistorySession {
    type Error = Error;
    fn invalid(message: &str) -> Error {
        message.into()
    }
}

impl history::Transport for HistorySession {
    type Value = Value;
    fn protocol(&self) -> Result<SyncProtocol> {
        Ok(self.socket.negotiated()?.protocol)
    }

    async fn request(
        &self,
        kind: Request,
        payload: &(impl serde::Serialize + ?Sized),
    ) -> Result<Value> {
        if kind != Request::Versions {
            return Err(format!("Unsupported history request {kind:?}").into());
        }
        self.socket.require_protocol(SyncProtocol::V3)?;
        self.device.version_reply(payload).await
    }

    fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
        serde_json::from_value(value).map_err(|e| e.to_string().into())
    }

    async fn restore_v3(&self, path: &str, entry: &Entry, version: &Version) -> Result<()> {
        Box::pin(v3::history::restore(
            &self.device,
            &self.socket,
            path,
            entry,
            version,
        ))
        .await
    }

    async fn restore_deleted_v3(&self, entries: Vec<Entry>) -> Result<history::Restored> {
        Box::pin(v3::history::restore_deleted(
            &self.device,
            &self.socket,
            entries,
            Self::message,
        ))
        .await
    }
}

impl Recovery for HistorySession {
    async fn pull(&self) -> Result<()> {
        Box::pin(sync_runtime::transfer::pull_session(
            &self.device,
            &self.socket,
            PullMode::History,
        ))
        .await
    }
    fn sync_active(&self) -> bool {
        self.device.session.engine.active()
    }
    fn schedule_pull(&self) {
        self.device.request_pull();
    }
    fn recovery_error(message: &str, error: Error) -> Error {
        format!("{message} {error}").into()
    }
    fn message(error: Error) -> String {
        error.to_string()
    }
}

impl Device {
    pub(crate) async fn version_reply(
        &self,
        request: &(impl serde::Serialize + ?Sized),
    ) -> Result<Value> {
        self.clock.boundary(crate::Fault::NetworkError).await?;
        self.remote
            .borrow()
            .engine
            .as_ref()
            .ok_or("missing simulation server")?
            .call(
                self.peer,
                serde_json::json!({"op":"versions", "data":request}),
            )
    }

    pub async fn select_version(&self, path: &str, revision: u64) -> Result<Version> {
        let history = self.session.engine.history(Self::invalid);
        let mut before = None;
        loop {
            let page = history
                .list_versions(self, self, path.into(), before, 25)
                .await?
                .ok_or("No synced file at this path")?;
            if let Some(version) = page
                .versions
                .into_iter()
                .find(|v| v.source_revision == revision)
            {
                return Ok(version);
            }
            before = Some(page.next_before.ok_or("Missing retained revision")?);
        }
    }

    pub async fn preview_version(
        &self,
        path: &str,
        version: &Version,
    ) -> Result<(String, Vec<u8>)> {
        let entry = self.store.local_state(path).ok_or("Missing active entry")?;
        let remote = version.retained(entry.entry_id.parse()?)?;
        self.with_history(async |socket| {
            Box::pin(v3::history::preview(
                self,
                &socket,
                remote,
                |name, bytes| Ok((name, bytes)),
            ))
            .await
        })
        .await
    }

    // Keep the nested scan, history mutation and pull futures inside the
    // host, just as for scheduled transfers.
    pub fn restore_version<'a>(
        &'a self,
        path: &'a str,
        version: &'a Version,
    ) -> LocalBoxFuture<'a, Result<()>> {
        Box::pin(async move {
            self.session
                .engine
                .history(Self::invalid)
                .restore_version(self.clone(), self, path, || {
                    Ok((self.clone(), version.clone()))
                })
                .await
        })
    }

    pub fn restore_deleted(
        &self,
        entries: Vec<Entry>,
    ) -> LocalBoxFuture<'_, Result<history::Restored>> {
        Box::pin(async move {
            self.session
                .engine
                .history(Self::invalid)
                .restore_entries(self.clone(), self, || Ok((self.clone(), entries)))
                .await
        })
    }
}

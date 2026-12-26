//! The shared channel owns request IDs, validation, notifications and request
//! lifetimes. This adapter drives its frames and timers on the vault executor.
use crate::{Error, LocalTasks, Result};
use futures_util::{
    SinkExt, StreamExt,
    future::{AbortHandle, Abortable},
};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    rc::{Rc, Weak},
    time::Duration,
};
use sync_protocol::{
    realtime::{
        self, Input, Notification, Request, Subscription, Ticket,
        channel::{self, Channel},
    },
    transport::SOCKET,
};
use sync_runtime::driver::connection;
use tokio::{sync::mpsc, time};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest, http::header::SEC_WEBSOCKET_PROTOCOL},
};

pub trait Events {
    fn notify(&self, event: Notification) -> Result<()>;
    fn error(&self, error: &Error) -> Result<()>;
    fn closed(&self, code: u16, reason: &str, fault: Option<&Error>) -> Result<()>;
}
impl<H: connection::ListenerHost<Error = Error>> Events for connection::Listener<H> {
    fn notify(&self, event: Notification) -> Result<()> {
        self.notify(event)
    }
    fn error(&self, error: &Error) -> Result<()> {
        self.error(error)
    }
    fn closed(&self, code: u16, reason: &str, fault: Option<&Error>) -> Result<()> {
        self.closed(code, reason, fault)
    }
}
struct Io {
    data: crate::app_data::AppData,
    outgoing: mpsc::UnboundedSender<Message>,
    channel: Weak<Channel<Io>>,
    events: Box<dyn Events>,
    tasks: LocalTasks<Error>,
    access: Rc<crate::access::Access>,
    renewal: RefCell<Option<AbortHandle>>,
    heartbeat: RefCell<Option<AbortHandle>>,
}
impl Io {
    fn send_frame(&self, frame: &Value) -> Result<()> {
        #[cfg(synch_adaptive_e2e)]
        if let Some(probe) = &self.access.probe
            && frame["type"] == "commit_mutations"
        {
            probe.commit();
        }
        self.outgoing
            .send(Message::Text(frame.to_string().into()))
            .map_err(|_| Error::closed())
    }
    fn spawn(&self, future: impl Future<Output = ()> + 'static) -> AbortHandle {
        let (cancel, registration) = AbortHandle::new_pair();
        self.tasks.spawn(async move {
            let _ = Abortable::new(future, registration).await;
        });
        cancel
    }
}
impl channel::Host for Io {
    type Error = Error;
    type Body = Value;
    type Errors = realtime::Deployment;
    type Cancel = AbortHandle;
    fn connection(_: &Self::Errors, message: &str) -> Error {
        Error::Connection(message.into())
    }
    fn fault(deployment: &Self::Errors, fault: realtime::Fault) -> Error {
        match fault {
            realtime::Fault::Server { code, .. }
                if *deployment == realtime::Deployment::SelfHosted
                    && code == "server_update_required" =>
            {
                Error::SelfHostedUpdateRequired
            }
            other => other.into(),
        }
    }
    async fn confirm_deployment(
        &self,
        observed: realtime::DeploymentState,
    ) -> Result<realtime::DeploymentState> {
        let data = self.data.clone();
        let base = self.access.base_url().to_owned();
        tokio::task::spawn_blocking(move || data.confirm_deployment(&base, observed))
            .await
            .map_err(|e| Error::Local(e.to_string()))?
    }
    fn start(&self) -> Result<()> {
        let weak = self.channel.clone();
        let handle = self.spawn(async move {
            loop {
                time::sleep(Duration::from_millis(SOCKET.heartbeat_interval_ms.into())).await;
                let Some(ch) = weak.upgrade() else { break };
                if ch.heartbeat(&Value::Null).is_err() {
                    break;
                }
            }
        });
        self.heartbeat.replace(Some(handle));
        Ok(())
    }
    fn schedule_renewal(&self, delay_ms: u32) -> Result<()> {
        let weak = self.channel.clone();
        let access = self.access.clone();
        let handle = self.spawn(async move {
            time::sleep(Duration::from_millis(delay_ms.into())).await;
            let token = time::timeout(
                Duration::from_millis(SOCKET.request_timeout_ms.into()),
                access.refresh_token(),
            )
            .await;
            if let Some(ch) = weak.upgrade() {
                let _ = ch.renew(
                    token
                        .ok()
                        .and_then(Result::ok)
                        .map(|t| Value::String(t.to_string())),
                );
            }
        });
        if let Some(previous) = self.renewal.replace(Some(handle)) {
            previous.abort();
        }
        Ok(())
    }
    fn detach(&self) {
        if let Some(handle) = self.renewal.take() {
            handle.abort();
        }
        if let Some(handle) = self.heartbeat.take() {
            handle.abort();
        }
    }
    fn disconnect(&self) {
        let _ = self.outgoing.send(Message::Close(None));
    }
    fn deadline(&self, ticket: &Ticket, heartbeat: bool) -> Result<Option<AbortHandle>> {
        let weak = self.channel.clone();
        let (id, serial) = (ticket.id.clone(), ticket.serial);
        let millis = if heartbeat {
            SOCKET.heartbeat_timeout_ms
        } else {
            SOCKET.request_timeout_ms
        };
        Ok(Some(self.spawn(async move {
            time::sleep(Duration::from_millis(millis.into())).await;
            if let Some(ch) = weak.upgrade() {
                let _ = ch.timeout(&id, serial);
            }
        })))
    }
    fn cancel(handle: AbortHandle) -> Result<()> {
        handle.abort();
        Ok(())
    }
    fn encode_v3(
        batch: &[sync_protocol::realtime::V3Mutation<'_>],
    ) -> std::result::Result<Self::Body, Self::Error> {
        serde_json::to_value(batch).map_err(|_| Error::Local("Invalid v3 batch".into()))
    }
    fn send(&self, request: Request, id: &str, input: &Value) -> Result<()> {
        let contract = request.contract();
        // The Workers automatic heartbeat response requires this field order.
        if request == Request::Heartbeat {
            return self
                .outgoing
                .send(Message::Text(
                    r#"{"type":"heartbeat","requestId":"heartbeat"}"#.into(),
                ))
                .map_err(|_| Error::closed());
        }
        let mut frame = json!({"type":contract.send,"requestId":id});
        match contract.input {
            Input::Fields(fields) => {
                for &field in fields {
                    if let Some(v) = input.get(field) {
                        frame[field] = v.clone();
                    }
                }
            }
            Input::Wrap(key) => frame[key] = input.clone(),
        }
        self.send_frame(&frame)
    }
    fn output(request: Request, body: &Value) -> Result<Value> {
        let mut output = json!({});
        for &key in request.contract().output {
            if let Some(value) = body.get(key) {
                output[key] = value.clone();
            }
        }
        Ok(output)
    }
    fn subscribe(&self, frame: &Value) -> Result<()> {
        self.send_frame(frame)
    }
    fn notify(&self, event: Notification) -> Result<()> {
        self.events.notify(event)
    }
    fn error(&self, error: &Error) -> Result<()> {
        self.events.error(error)
    }
    fn closed(&self, code: u16, reason: &str, fault: Option<&Error>) -> Result<()> {
        self.events.closed(code, reason, fault)
    }
}
#[derive(Clone)]
pub struct Socket(Rc<Channel<Io>>);
impl Socket {
    pub async fn open(
        access: Rc<crate::access::Access>,
        data: &crate::app_data::AppData,
        token: &str,
        cursor: u64,
        events: impl Events + 'static,
        tasks: LocalTasks<Error>,
    ) -> Result<Self> {
        let mut request = access
            .socket_url()?
            .into_client_request()
            .map_err(|_| Error::Local("Invalid socket URL".into()))?;
        let deployment = realtime::Deployment::from_hostname(request.uri().host());
        let protocols = format!("{}, {}{}", SOCKET.protocol, SOCKET.auth_prefix, token);
        let mut header = protocols
            .parse::<reqwest::header::HeaderValue>()
            .map_err(|_| Error::Local("Invalid socket credential".into()))?;
        header.set_sensitive(true);
        request.headers_mut().insert(SEC_WEBSOCKET_PROTOCOL, header);
        let (mut ws, response) = time::timeout(
            Duration::from_millis(SOCKET.request_timeout_ms.into()),
            connect_async(request),
        )
        .await
        .map_err(|_| Error::Connection("Socket handshake timed out".into()))?
        .map_err(|_| Error::Connection("Could not open sync websocket".into()))?;
        if response
            .headers()
            .get(SEC_WEBSOCKET_PROTOCOL)
            .and_then(|h| h.to_str().ok())
            != Some(SOCKET.protocol)
        {
            return Err(Error::Connection(
                "Unexpected sync websocket protocol".into(),
            ));
        }
        let (outgoing, mut outgoing_rx) = mpsc::unbounded_channel();
        let mut hello = json!({"lastKnownCursor": cursor});
        if let Some(version) = access.cli_version {
            hello["clientType"] = json!("cli");
            hello["clientVersion"] = json!(version);
        }
        let ch = Rc::new_cyclic(|weak| {
            Channel::new(
                Io {
                    data: data.clone(),
                    outgoing,
                    channel: weak.clone(),
                    events: Box::new(events),
                    tasks: tasks.clone(),
                    access: access.clone(),
                    renewal: RefCell::default(),
                    heartbeat: RefCell::default(),
                },
                deployment,
                deployment,
            )
        });
        let weak = Rc::downgrade(&ch);
        tasks.spawn(async move {
            loop {
                tokio::select! {
                    frame = outgoing_rx.recv() => {
                        let Some(frame) = frame else { break };
                        let closing = matches!(frame, Message::Close(_));
                        if ws.send(frame).await.is_err() || closing { break }
                    }
                    message = ws.next() => {
                        let Some(channel) = weak.upgrade() else { break };
                        match message {
                            Some(Ok(Message::Text(text))) => {
                                let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                                    let _ = channel.invalid_json();
                                    continue
                                };
                                #[cfg(synch_adaptive_e2e)]
                                crate::session::adaptive_e2e::interrupt_commit(&frame);
                                let kind = frame["type"].as_str().unwrap_or("");
                                let id = frame["requestId"].as_str();
                                if channel.receive(kind, id, &frame, || frame.clone()).is_err() { break }
                            }
                            Some(Ok(Message::Close(frame))) => {
                                let (code, reason) = frame.as_ref().map_or((1005, ""), |f| (f.code.into(), f.reason.as_str()));
                                let _ = channel.disconnected(code, reason);
                                return;
                            }
                            Some(Ok(Message::Ping(_))) => {
                                if ws.flush().await.is_err() { break }
                            }
                            Some(Ok(_)) => (),
                            _ => break,
                        }
                    }
                }
            }
            if let Some(channel) = weak.upgrade() {
                let _ = channel.failed_connection();
            }
        });
        ch.open(async { Ok(None) }, hello).await?;
        // Only a confirmed self-hosted session qualifies. Reconnects and
        // isolated sockets share the same Access for the life of a command.
        if access.cli_version.is_some()
            && deployment == realtime::Deployment::SelfHosted
            && ch.deployment_state() == realtime::DeploymentState::V2
            && let Some(deadline) = realtime::server_upgrade_deadline()
            && !access.upgrade_warned.replace(true)
        {
            eprintln!(
                "Warning: Sync still works. Update the Synch server to the latest version by {}. {}",
                deadline,
                crate::error::SERVER_GUIDE
            );
        }
        Ok(Self(ch))
    }
    pub async fn request(&self, kind: Request, input: Value) -> Result<Value> {
        self.0.request(kind, input).await
    }
    pub async fn commit_v3(&self, batch: &[realtime::V3Mutation<'_>]) -> Result<Value> {
        self.0.commit_v3(batch).await
    }
    pub fn policy(&self) -> realtime::Policy {
        self.0.policy()
    }
}
impl connection::Socket for Socket {
    type Error = Error;
    type Selection = Value;
    fn cursor(&self) -> Result<u64> {
        Ok(self.0.cursor())
    }
    fn close(&self) -> Result<()> {
        self.0.close()
    }
    fn protocol_error() -> Self::Error {
        Error::Local("Unexpected sync protocol".into())
    }
    fn negotiated(&self) -> Result<sync_protocol::realtime::NegotiatedSession> {
        self.0.negotiated()
    }
    fn storage(&self, watch: bool) -> Result<()> {
        self.0.subscribe(if watch {
            Subscription::WatchStorage
        } else {
            Subscription::UnwatchStorage
        })
    }
    fn watch(&self, ids: Option<&[String]>) -> Result<()> {
        self.0
            .subscribe(ids.map_or(Subscription::UnwatchPresence, |ids| {
                Subscription::WatchPresence(ids.to_vec())
            }))
    }
    fn publish(&self, update: Option<(&str, &Value)>) -> Result<()> {
        self.0.subscribe(
            update.map_or(Subscription::ClearPresence, |(id, selection)| {
                Subscription::UpdatePresence {
                    entry_id: id.into(),
                    selection: selection.clone(),
                }
            }),
        )
    }
}

#[test]
fn only_self_hosted_connections_show_server_upgrade_instructions() {
    use realtime::Deployment::{Managed, SelfHosted, Unknown};
    use sync_runtime::driver::errors::Kind;

    for deployment in [Managed, Unknown, SelfHosted] {
        let fault = realtime::Fault::Server {
            code: "server_update_required".into(),
            message: "Update the Synch server to 2026.12.15".into(),
        };
        let error = <Io as channel::Host>::fault(&deployment, fault);
        assert_eq!(error.kind(), Some(Kind::UpdateRequired));
        let text = error.to_string();
        assert!(!text.contains("2026.12.15"));
        for expected in [
            "latest version",
            "server_update_required",
            crate::error::SERVER_GUIDE,
        ] {
            assert_eq!(text.contains(expected), deployment == SelfHosted);
        }
        assert!(text.contains("Local edits are preserved"));
    }
}

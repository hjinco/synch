pub const REPAIR_MESSAGE: &str = "vault sync is temporarily paused for repair";

mod capabilities;
pub mod channel;
mod compatibility;
#[cfg(synch_fixed_e2e)]
pub use compatibility::fixed_grace;
mod protocol;
mod version;
pub use capabilities::{Capabilities, Deployment};
pub use compatibility::{
    DeploymentState, LocalEdits, NegotiatedSession, RELEASE_ROLLOUT, ReadSource, Rollout,
    SyncProtocol,
};
pub use protocol::*;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
pub use version::{ApiVersion, MIN_SUPPORTED_API_VERSION};

#[derive(Debug, PartialEq)]
pub enum Fault {
    Invalid(String),
    Server { code: String, message: String },
}
impl Fault {
    fn invalid(message: &str) -> Self {
        Self::Invalid(message.into())
    }
    fn server(body: &Value) -> Self {
        let (Some(code), Some(message)) = (body["code"].as_str(), body["message"].as_str()) else {
            return Self::invalid("sync websocket returned invalid error");
        };
        Self::Server {
            code: code.into(),
            message: message.into(),
        }
    }
}

#[derive(Default, Clone, Copy, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    pub storage_limit_bytes: u64,
    pub max_file_size_bytes: u64,
}
#[derive(Default, Clone, Copy, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Storage {
    pub storage_used_bytes: u64,
    pub storage_limit_bytes: u64,
}

fn integer(v: &Value) -> Option<u64> {
    v.as_u64().filter(|n| *n <= sync_platform::MAX_SAFE_INTEGER)
}
fn bytes(v: &Value) -> Result<u64, Fault> {
    integer(v).ok_or_else(|| Fault::invalid("sync websocket returned invalid storage status"))
}

#[derive(Debug, PartialEq)]
pub enum Event<T> {
    Ignore,
    Error(Fault),
    SessionError(Vec<T>, Fault),
    Notify(Notification),
    Renewal(T, Option<u32>),
    Heartbeat(T, Result<(), String>),
    Reply(T, Result<Request, Fault>),
}

#[derive(Debug, PartialEq)]
pub enum Notification {
    Cursor(u64),
    Storage(Storage),
    Policy(Policy, Storage),
    Presence(Value),
    Cleared(String),
    Availability(bool),
}

struct Pending<T> {
    serial: u64,
    request: Request,
    token: T,
}
pub struct Ticket {
    pub id: String,
    pub serial: u64,
}

pub struct Session<T> {
    next: u64,
    next_request: u64,
    pending: HashMap<String, Pending<T>>,
    renewal_ms: Option<u32>,
    pub cursor: u64,
    deployment: Deployment,
    deployment_state: DeploymentState,
    rollout: Option<Rollout>,
    negotiated: Option<NegotiatedSession>,
    pub policy: Policy,
    pub storage: Storage,
}
impl<T> Default for Session<T> {
    fn default() -> Self {
        Self::new(Deployment::Unknown)
    }
}

impl<T> Session<T> {
    pub fn new(deployment: Deployment) -> Self {
        Self {
            next: 0,
            next_request: 0,
            pending: HashMap::new(),
            renewal_ms: None,
            cursor: 0,
            deployment,
            deployment_state: DeploymentState::Unknown,
            rollout: compatibility::rollout(),
            negotiated: None,
            policy: Policy::default(),
            storage: Storage::default(),
        }
    }

    pub fn capabilities(&self) -> Option<Capabilities> {
        self.negotiated.map(|s| s.capabilities)
    }

    pub fn supports_presence(&self) -> bool {
        self.capabilities().is_some_and(|c| c.presence)
    }

    pub fn begin(&mut self, request: Request, token: T) -> Option<Ticket> {
        // Cloudflare auto-replies only to the exact heartbeat frame. Its wire
        // ID is constant, so timers also carry a unique local generation.
        if request == Request::Heartbeat && self.pending.contains_key("heartbeat") {
            return None;
        }
        self.next += 1;
        let serial = self.next;
        let id = if request == Request::Heartbeat {
            "heartbeat".into()
        } else {
            self.next_request += 1;
            format!("sync-request-{}", self.next_request)
        };
        self.pending.insert(
            id.clone(),
            Pending {
                serial,
                request,
                token,
            },
        );
        Some(Ticket { id, serial })
    }
    pub fn token_mut(&mut self, ticket: &Ticket) -> Option<&mut T> {
        self.pending
            .get_mut(&ticket.id)
            .filter(|p| p.serial == ticket.serial)
            .map(|p| &mut p.token)
    }
    pub fn expired(&self, id: &str, serial: u64) -> Option<Request> {
        self.pending
            .get(id)
            .filter(|p| p.serial == serial)
            .map(|p| p.request)
    }
    fn disconnect(&mut self) -> Vec<T> {
        self.negotiated = None;
        self.drain()
    }

    // A session_error can reject all requests while the socket stays live.
    pub fn drain(&mut self) -> Vec<T> {
        let mut pending: Vec<_> = std::mem::take(&mut self.pending).into_values().collect();
        pending.sort_unstable_by_key(|p| p.serial);
        pending.into_iter().map(|p| p.token).collect()
    }
    pub fn subscription(&self, action: Subscription) -> Option<Value> {
        use Subscription::*;
        Some(match action {
            WatchStorage => json!({"type":"watch_storage_status"}),
            UnwatchStorage => json!({"type":"unwatch_storage_status"}),
            _ if !self.supports_presence() => return None,
            WatchPresence(ids) => json!({"type":"watch_presence","entryIds":presence_ids(ids)}),
            UnwatchPresence => json!({"type":"unwatch_presence"}),
            ClearPresence => json!({"type":"presence_clear"}),
            UpdatePresence {
                entry_id,
                selection,
            } => json!({"type":"presence_update","entryId":entry_id,"selection":selection}),
        })
    }

    fn storage(&mut self, body: &Value, policy_changed: bool) -> Result<(), Fault> {
        let policy = if policy_changed {
            let p = &body["policy"];
            if p.is_null() {
                return Err(Fault::invalid(
                    "sync websocket response is missing its policy",
                ));
            }
            Policy {
                storage_limit_bytes: bytes(&p["storageLimitBytes"])?,
                max_file_size_bytes: bytes(&p["maxFileSizeBytes"])?,
            }
        } else {
            self.policy
        };
        let used = bytes(&body["storageStatus"]["storageUsedBytes"])?;
        self.policy = policy;
        self.storage = Storage {
            storage_used_bytes: used,
            storage_limit_bytes: policy.storage_limit_bytes,
        };
        Ok(())
    }
    fn renewal_delay(body: &Value) -> Option<u32> {
        let delay = integer(&body["reauthenticateAfterMs"])?;
        Some(delay.clamp(5_000, 14 * 60_000) as u32)
    }
    fn hello(&mut self, body: &Value) -> Result<(), Fault> {
        if self.negotiated.is_some() {
            return Err(Fault::invalid("sync websocket already completed hello"));
        }
        let session = NegotiatedSession::select(
            Capabilities::from_hello(self.deployment, body),
            self.rollout,
            self.deployment_state,
        )?;
        let cursor = integer(&body["cursor"])
            .ok_or_else(|| Fault::invalid("sync websocket returned invalid cursor"))?;
        self.storage(body, true)?;
        self.renewal_ms = Self::renewal_delay(body);
        self.cursor = cursor;
        // A legacy build accepts unversioned replies. Only a rollout
        // handshake can confirm the deployment's protocol.
        if self.rollout.is_some() {
            self.deployment_state = self.deployment_state.observe(session.protocol);
        }
        self.negotiated = Some(session);
        Ok(())
    }
    // Decode control bodies lazily. Ordinary replies only need the envelope:
    // the host can hand the original encrypted page straight to the caller.
    pub fn receive(
        &mut self,
        kind: &str,
        id: Option<&str>,
        body: impl FnOnce() -> Value,
    ) -> Event<T> {
        use Event::*;
        match kind {
            "cursor_advanced" => {
                return integer(&body()["cursor"]).map_or_else(
                    || Error(Fault::invalid("sync websocket returned invalid cursor")),
                    |cursor| Notify(Notification::Cursor(cursor)),
                );
            }
            "policy_updated" | "storage_status_updated" => {
                let changed = kind == "policy_updated";
                return match self.storage(&body(), changed) {
                    Err(e) => Error(e),
                    Ok(()) if changed => Notify(Notification::Policy(self.policy, self.storage)),
                    Ok(()) => Notify(Notification::Storage(self.storage)),
                };
            }
            "presence_updated" => {
                return presence(body()).map_or(Ignore, |v| Notify(Notification::Presence(v)));
            }
            "presence_cleared" => {
                return body()["presenceId"]
                    .as_str()
                    .map_or(Ignore, |s| Notify(Notification::Cleared(s.into())));
            }
            "presence_availability" => {
                return body()["enabled"]
                    .as_bool()
                    .map_or(Ignore, |v| Notify(Notification::Availability(v)));
            }
            "session_error" => {
                let error = Fault::server(&body());
                return SessionError(self.drain(), error);
            }
            _ => (),
        }
        let Some(p) = id.and_then(|id| self.pending.remove(id)) else {
            // A delayed renewal acknowledgement can arrive after its retry timer.
            if matches!(kind, "reauthenticated" | "reauthentication_failed") {
                return Ignore;
            }
            return Error(Fault::Invalid(format!(
                "sync websocket returned a response for unknown request {}",
                id.unwrap_or("undefined")
            )));
        };
        if p.request == Request::Reauthenticate {
            let delay = if kind == "reauthenticated" {
                Self::renewal_delay(&body())
            } else {
                None
            };
            return Renewal(p.token, delay);
        }
        if p.request == Request::Heartbeat {
            return Heartbeat(p.token, Request::Heartbeat.check(kind));
        }
        let result = match kind {
            "commit_rejected"
            | "commit_mutations_failed"
            | "entry_states_list_failed"
            | "entry_versions_list_failed"
            | "deleted_entries_list_failed"
            | "entry_restore_failed"
            | "deleted_entries_purge_failed" => Err(Fault::server(&body())),
            "hello_ack" if p.request == Request::Hello => self.hello(&body()),
            _ => p.request.check(kind).map_err(Fault::Invalid),
        };
        Reply(p.token, result.map(|()| p.request))
    }
}
fn presence(body: Value) -> Option<Value> {
    let selection = &body["selection"];
    for point in ["anchor", "head"] {
        integer(&selection[point]["line"])?;
        integer(&selection[point]["ch"])?;
    }
    for id in ["presenceId", "entryId", "userId"] {
        if body[id].as_str()?.is_empty() {
            return None;
        }
    }
    body["displayName"].as_str()?;
    Some(json!({
        "presenceId": body["presenceId"],
        "entryId": body["entryId"],
        "userId": body["userId"],
        "displayName": body["displayName"],
        "selection": selection,
    }))
}

#[cfg(test)]
mod tests;

mod v2;
mod v3;
pub use v2::V2Request;
pub use v3::{Proof as V3Proof, V3Mutation};

use super::Fault;
use serde_json::Value;

pub const CURSOR_AHEAD: &str = "cursor_ahead_of_server";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    Hello,
    Reauthenticate,
    States,
    Versions,
    Deleted,
    Purge,
    Detach,
    V2(V2Request),
    V3Commit,
    Heartbeat,
}

// Only select wire fields. In particular, never spread a local record into a
// server request. Encrypted batches and pages can stay in the host JSON codec.
pub enum Input {
    Fields(&'static [&'static str]),
    Wrap(&'static str),
}

pub struct Contract {
    pub send: &'static str,
    pub input: Input,
    pub expect: &'static str,
    operation: &'static str,
    pub output: &'static [&'static str],
}

fn spec(
    send: &'static str,
    input: Input,
    expect: &'static str,
    operation: &'static str,
    output: &'static [&'static str],
) -> Contract {
    Contract {
        send,
        input,
        expect,
        operation,
        output,
    }
}

impl Request {
    pub fn contract(self) -> Contract {
        use Input::*;
        use Request::*;
        match self {
            Hello => spec(
                "hello",
                Fields(&["lastKnownCursor", "clientType", "clientVersion"]),
                "hello_ack",
                "hello",
                &[],
            ),
            Reauthenticate => spec(
                "reauthenticate",
                Wrap("token"),
                "reauthenticated",
                "reauthenticate",
                &[],
            ),
            States => spec(
                "list_entry_states",
                Fields(&["sinceCursor", "targetCursor", "after", "limit", "entryIds"]),
                "entry_states_listed",
                "list entry states",
                &["targetCursor", "hasMore", "nextAfter", "entries"],
            ),
            Versions => spec(
                "list_entry_versions",
                Fields(&["entryId", "before", "limit"]),
                "entry_versions_listed",
                "list entry versions",
                &["entryId", "versions", "hasMore", "nextBefore"],
            ),
            Deleted => spec(
                "list_deleted_entries",
                Fields(&["before", "limit"]),
                "deleted_entries_listed",
                "list deleted entries",
                &["entries", "hasMore", "nextBefore"],
            ),
            Purge => spec(
                "purge_deleted_entries",
                Wrap("entries"),
                "deleted_entries_purged",
                "purge deleted entries",
                &["results"],
            ),
            Detach => spec(
                "detach_local_vault",
                Fields(&[]),
                "local_vault_detached",
                "local vault detach",
                &[],
            ),
            V3Commit => commit_contract(),
            V2(request) => request.contract(),
            Heartbeat => spec("heartbeat", Fields(&[]), "heartbeat_ack", "heartbeat", &[]),
        }
    }

    pub(super) fn check(self, kind: &str) -> Result<(), String> {
        let c = self.contract();
        if kind == c.expect {
            return Ok(());
        }
        let article = if c.expect.starts_with("entry_") {
            "an"
        } else {
            "a"
        };
        Err(format!(
            "{} did not produce {article} {} response",
            c.operation, c.expect
        ))
    }
}

pub fn paused(code: u16, reason: &str) -> bool {
    matches!(code, 1013 | 4403) && reason == "sync paused for vault repair"
}

pub fn close_error(code: u16, reason: &str) -> Option<Fault> {
    let (code, message) = if code == 1013 && reason == "shared sync paused" {
        (
            "sharing_suspended",
            "Shared vault sync is paused until the organization renews Plus",
        )
    } else if paused(code, reason) {
        ("sync_paused", crate::realtime::REPAIR_MESSAGE)
    } else if code == 4406 {
        ("update_required", "Update the Synch client before syncing")
    } else if code == 4409 {
        (
            "local_vault_replaced",
            if reason.is_empty() {
                "connection replaced by a newer sync session for this local vault"
            } else {
                reason
            },
        )
    } else {
        return None;
    };
    Some(Fault::Server {
        code: code.into(),
        message: message.into(),
    })
}

/// Only attach these access errors when the server actually sent a
/// corresponding session_error. An unpaired close keeps its usual handling.
pub(super) fn paired_access_error(code: u16, reason: &str) -> Option<&'static str> {
    match (code, reason) {
        (4401, "missing socket session") | (4403, "vault access denied") => Some("unauthorized"),
        (1013, "vault access temporarily unavailable") => Some("access_unavailable"),
        _ => None,
    }
}

pub enum Subscription {
    WatchStorage,
    UnwatchStorage,
    WatchPresence(Vec<String>),
    UnwatchPresence,
    ClearPresence,
    UpdatePresence { entry_id: String, selection: Value },
}

// Match JavaScript String.trim, including the byte order mark.
pub fn presence_ids(ids: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    ids.iter()
        .map(|s| sync_platform::trim_js(s))
        .filter(|s| !s.is_empty() && seen.insert(*s))
        .take(100)
        .map(str::to_owned)
        .collect()
}

fn commit_contract() -> Contract {
    spec(
        "commit_mutations",
        Input::Wrap("mutations"),
        "commit_mutations_committed",
        "commit batch",
        &["cursor", "results"],
    )
}

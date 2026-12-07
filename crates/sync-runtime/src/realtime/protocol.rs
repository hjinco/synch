use super::Fault;
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Request {
    Hello,
    States,
    Versions,
    Deleted,
    Restore,
    RestoreMany,
    Purge,
    Detach,
    Commit,
    CommitMany,
    Heartbeat,
}

// Only select wire fields. In particular, never spread a local record into a
// server request. Encrypted batches and pages can stay in the host JSON codec.
pub enum Input {
    Fields(&'static [&'static str]),
    Wrap(&'static str),
    SingleMutation,
}

pub struct Contract {
    pub send: &'static str,
    pub input: Input,
    pub expect: &'static str,
    operation: &'static str,
    pub output: &'static [&'static str],
}

impl Request {
    pub fn contract(self) -> Contract {
        use Input::*;
        use Request::*;
        let spec = |send, input, expect, operation, output| Contract {
            send,
            input,
            expect,
            operation,
            output,
        };
        match self {
            Hello => spec("hello", Wrap("lastKnownCursor"), "hello_ack", "hello", &[]),
            States => spec(
                "list_entry_states",
                Fields(&["sinceCursor", "targetCursor", "after", "limit", "entryIds"]),
                "entry_states_listed",
                "list entry states",
                &[
                    "targetCursor",
                    "totalEntries",
                    "hasMore",
                    "nextAfter",
                    "entries",
                ],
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
            Restore => spec(
                "restore_entry_version",
                Fields(&[
                    "entryId",
                    "versionId",
                    "baseRevision",
                    "op",
                    "blobId",
                    "encryptedMetadata",
                ]),
                "entry_version_restored",
                "restore entry version",
                &[
                    "entryId",
                    "restoredFromVersionId",
                    "restoredFromRevision",
                    "cursor",
                    "revision",
                ],
            ),
            RestoreMany => spec(
                "restore_entry_versions",
                Wrap("restores"),
                "entry_versions_restored",
                "restore entry versions",
                &["cursor", "results"],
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
            Commit | CommitMany => spec(
                "commit_mutations",
                if self == Commit {
                    SingleMutation
                } else {
                    Wrap("mutations")
                },
                "commit_mutations_committed",
                "commit batch",
                &["cursor", "results"],
            ),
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

pub fn single_commit(result: &Value) -> Result<Value, Fault> {
    use serde_json::json;
    match result["status"].as_str() {
        Some("accepted") => Ok(
            json!({"cursor":result["cursor"], "entryId":result["entryId"], "revision":result["revision"]}),
        ),
        Some("rejected") => Err(Fault::server(result, true)),
        _ => Err(Fault::invalid("commit batch returned no result")),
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
        ("sync_paused", "vault sync is temporarily paused for repair")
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
        expected: None,
        received: None,
    })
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
        .map(|s| s.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')))
        .filter(|s| !s.is_empty() && seen.insert(*s))
        .take(100)
        .map(str::to_owned)
        .collect()
}

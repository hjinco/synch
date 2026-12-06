use crate::Operation;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub entry_id: String,
    pub op: Operation,
    pub path: String,
    pub hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Incoming {
    pub entry_id: String,
    pub deleted: bool,
    pub path: String,
    pub final_path: Option<String>,
    pub hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Policy {
    ConflictCopy,
    PreferRemote,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Input {
    Incoming {
        pending: Pending,
        incoming: Incoming,
    },
    Unmerged {
        op: Operation,
        policy: Policy,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    VerifyFile,
    Accept,
    Merge,
    Copy,
    Discard,
}

pub fn plan_conflict(input: Input) -> Action {
    match input {
        Input::Unmerged {
            op: Operation::Upsert,
            policy: Policy::ConflictCopy,
        } => Action::Copy,
        Input::Unmerged { .. } => Action::Discard,
        Input::Incoming { pending, incoming } => {
            if pending.entry_id != incoming.entry_id {
                return Action::Merge;
            }
            match pending.op {
                Operation::Delete if incoming.deleted && pending.path == incoming.path => {
                    Action::Accept
                }
                // Matching metadata still requires the host to verify the bytes on disk.
                Operation::Upsert
                    if !incoming.deleted
                        && incoming.final_path.as_ref() == Some(&pending.path)
                        && pending.hash.is_some()
                        && pending.hash == incoming.hash =>
                {
                    Action::VerifyFile
                }
                _ => Action::Merge,
            }
        }
    }
}

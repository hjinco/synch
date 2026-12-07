pub mod checkpoint;
pub mod conflict;
pub mod coordinator;
pub mod crypto;
pub mod history;
pub mod local;
pub mod mutation;
pub mod operations;
pub mod pull;
pub mod push;
pub mod realtime;
pub mod reconcile;
pub mod recovery;
pub mod rules;
pub mod scheduler;
pub mod store;
mod text_merge;
pub mod transfer;

pub use text_merge::merge_text3;

#[derive(serde::Deserialize, serde::Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Upsert,
    Delete,
}

#[cfg(test)]
mod local_fixture;

pub mod checkpoint;
pub mod conflict;
pub mod local;
pub mod pull;
pub mod pull_run;
pub mod push;
pub mod push_run;
pub mod reconcile;
pub mod recovery;
pub mod scheduler;
mod text_merge;

pub use text_merge::merge_text3;

#[derive(serde::Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Operation {
    Upsert,
    Delete,
}

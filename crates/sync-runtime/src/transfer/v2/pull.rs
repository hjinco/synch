mod alias;
mod application;
mod content;
mod evidence;
mod execute;
pub(crate) use evidence::replay;
mod groups;
mod listing;
mod manifest;
mod model;
pub mod payload;
mod pending;
mod placement;
mod planning;
mod ports;
mod preparation;
mod recovery;
mod run;
mod selection;
mod service;
mod session;
pub(crate) use session::{ContentSource, PullContent};
mod window;

use crate::Progress;
use crate::execution::{
    listing::Request,
    selection::{DeferredFiles, Lookup, Marker, PathFilter, SelectionStore},
};
pub use application::{
    Application, AppliedFiles, ApplyFailure, Conflict, DiskExpectation, Download, FileEvent, Merge,
};
pub(crate) use application::{Remote, Write};
pub use content::Content;
pub(crate) use execute::execute;
pub use execute::{Apply, ExpectedFile, JournalPlan};
use model::{Adoption, Batch, Entry, Locks, Move, Plan, unique};
pub use model::{Base, Options, Pending, Rollback, State, StoredEntry};
use placement::Placement;
pub use ports::*;
#[cfg(test)]
pub(crate) use run::ResultSummary;
use sync_content::Metadata;
pub type Page = crate::execution::listing::Page<State>;
pub(crate) use service::PullService;
use sync_vault_store::Row;

use groups::group_applications;
use manifest::{Inspection, Item, Manifest};

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PullInput {
    pub entries: Vec<Candidate>,
    pub final_window: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    pub entry_id: String,
    pub updated_seq: u64,
    pub owner_id: Option<String>,
    pub moved: bool,
    pub prefer_latest: bool,
    #[serde(default)]
    rollback: bool,
    #[serde(default)]
    deleted: bool,
}

use sync_trace::evidence::legacy::Destination;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PullAction {
    decision: Destination,
    if_reserved: Destination,
}

#[derive(Clone, Copy)]
struct Route {
    deferred: bool,
    rollback: bool,
    deleted: bool,
    external: bool,
    moved: bool,
    managed: bool,
}
impl Route {
    fn decision(self) -> Destination {
        if self.deferred {
            Destination::Defer
        } else if self.rollback {
            Destination::Rollback
        } else if self.deleted {
            Destination::Delete
        } else if !self.external {
            Destination::Apply
        } else if self.moved || self.managed {
            Destination::Supersede
        } else {
            Destination::Conflict
        }
    }
}

// Hold the suffix starting at the first blocked change. If it contains a path
// owner, move the boundary back far enough to hold its dependents too.
fn first_deferred(entries: &[Candidate], sequences: &HashMap<&str, u64>) -> Option<u64> {
    let mut earliest_dependent: HashMap<&str, u64> = HashMap::new();
    let mut blocked = None;
    for item in entries {
        let Some(owner) = item.owner_id.as_deref() else {
            continue;
        };
        if owner.is_empty() || item.moved || item.prefer_latest {
            continue;
        }
        if sequences.contains_key(owner) {
            let first = earliest_dependent.entry(owner).or_insert(item.updated_seq);
            *first = (*first).min(item.updated_seq);
        } else {
            blocked = Some(item.updated_seq.min(blocked.unwrap_or(item.updated_seq)));
        }
    }
    let mut boundary = blocked?;
    let mut ordered: Vec<_> = entries.iter().collect();
    ordered.sort_by_key(|item| std::cmp::Reverse(item.updated_seq));
    for item in ordered {
        if item.updated_seq < boundary {
            break;
        }
        if let Some(first) = earliest_dependent.get(item.entry_id.as_str()) {
            boundary = boundary.min(*first);
        }
    }
    Some(boundary)
}

fn plan_pull(input: &PullInput, trace: Option<&sync_trace::Scope>) -> Vec<PullAction> {
    // A rollback still participates in checkpoint ordering but never frees its path.
    let sequences = input
        .entries
        .iter()
        .filter(|item| !item.rollback)
        .map(|item| (item.entry_id.as_str(), item.updated_seq))
        .collect();
    let boundary = if input.final_window {
        None
    } else {
        first_deferred(&input.entries, &sequences)
    };
    let deferred = |seq| boundary.is_some_and(|first| seq >= first);
    input
        .entries
        .iter()
        .map(|item| {
            let external = item
                .owner_id
                .as_deref()
                .is_some_and(|owner| sequences.get(owner).is_none_or(|seq| deferred(*seq)));
            let route = Route {
                deferred: deferred(item.updated_seq),
                rollback: item.rollback,
                deleted: item.deleted,
                external,
                moved: item.moved,
                managed: item.prefer_latest,
            };
            let decision = route.decision();
            if let Some(trace) = trace {
                evidence::record(trace, &item.entry_id, route, decision);
            }
            PullAction {
                decision,
                if_reserved: if item.prefer_latest {
                    Destination::Supersede
                } else {
                    Destination::Conflict
                },
            }
        })
        .collect()
}

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) use window::Owners;

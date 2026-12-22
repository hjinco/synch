//! Local watcher observations live outside the file indexes. Accepting an
//! upload replaces its pending row, sometimes before the next scan runs.
use super::{Draft, Invalid, Record};
use crate::{RevisionInfo, StateRow, Tables, read::MoveHistory};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use sync_content::v3::Id;

const FIELD: &str = "v3ObservedMoves";
pub(super) fn key(vault: Id) -> String {
    format!("@synch/v3/moves/{vault}")
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ObservedMove {
    pub entry: String,
    pub source: String,
    pub hash: String,
    /// Only an explicit null means the moved file was deleted.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub target: Option<MoveDestination>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct MoveDestination {
    pub path: String,
    pub hash: String,
    pub occupant: Option<String>,
}

#[derive(Debug)]
pub enum MoveEdit {
    Observe {
        before: Option<Box<ObservedMove>>,
        after: Option<Box<ObservedMove>>,
    },
    Prune(Vec<String>),
}

impl MoveEdit {
    pub fn observe(before: Option<ObservedMove>, after: Option<ObservedMove>) -> Self {
        Self::Observe {
            before: before.map(Box::new),
            after: after.map(Box::new),
        }
    }

    pub(super) fn entries(&self) -> &[String] {
        match self {
            Self::Observe { before, after } => after
                .as_ref()
                .or(before.as_ref())
                .map_or(&[], |m| std::slice::from_ref(&m.entry)),
            Self::Prune(entries) => entries,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct BoundMove {
    observed: ObservedMove,
    revision: u64,
    version: Box<RevisionInfo>,
    mutation: Option<String>,
}

impl BoundMove {
    // Compare the content identity as well as the path and digest. Reusing
    // a name and the same bytes in a later revision is not the same upload.
    fn bind(vault: Id, observed: ObservedMove, state: &StateRow) -> Option<Self> {
        let local = state.local.as_ref()?;
        // A first commit can already be visible to peers before its
        // response has installed a base on this device.
        let first_commit = state.committing()
            && state.base.revision == 0
            && state.remote.is_none()
            && state.base.path.is_none()
            && state.base.v3.is_none()
            && state.base.hash.is_none()
            && state.base.blob_id.is_none()
            && state.base.deleted;
        if state.entry_id != observed.entry
            || state.entry_id.parse::<Id>().is_err()
            || !(first_commit || state.remote_matches_live_v3_base())
            || local.live_hash(&observed.source) != Some(&observed.hash)
            || state.dirty.as_ref().is_some_and(|p| {
                !p.matches_v3_edit(local, &state.base)
                    || p.blocked.is_some()
                    || p.displacing()
                    || p.upload_attempt().is_some() && !state.matches_upload(vault)
            })
            || state.merge_output().is_some()
        {
            return None;
        }
        Some(Self {
            observed,
            revision: state.base.revision,
            version: local.v3.clone()?,
            mutation: state.dirty.as_ref().map(|p| p.mutation_id.clone()),
        })
    }

    fn matches(&self, vault: Id, state: &StateRow) -> bool {
        let Some(current) = Self::bind(vault, self.observed.clone(), state) else {
            return false;
        };
        current.version == self.version
            && ((current.revision == self.revision && current.mutation == self.mutation)
                || (self.mutation.is_some()
                    && current.mutation.is_none()
                    && self.revision.checked_add(1) == Some(current.revision)))
    }
}

type Journal = BTreeMap<String, BoundMove>;

fn read(record: Option<&Record>) -> Result<Journal, Invalid> {
    let Some(record) = record else {
        return Ok(BTreeMap::new());
    };
    let invalid = || Invalid("Invalid local move journal".into());
    let mut row = record.clone();
    let value = row.extra.remove(FIELD).ok_or_else(invalid)?;
    if row != Record::empty(row.entry_id.clone()) {
        return Err(invalid());
    }
    let journal: Journal = serde_json::from_value(value).map_err(|_| invalid())?;
    if journal
        .iter()
        .any(|(id, m)| &m.observed.entry != id || id.parse::<Id>().is_err())
    {
        return Err(invalid());
    }
    Ok(journal)
}

pub(crate) async fn load<S: Tables>(store: &S, vault: Id) -> Result<MoveHistory, S::Error> {
    let record = crate::by_id(store, key(vault)).await?;
    let journal = read(record.as_ref())?;
    let mut history = MoveHistory::default();
    if journal.is_empty() {
        return Ok(history);
    }
    let ids: Vec<_> = journal.keys().map(String::as_str).collect();
    let states = crate::states(store, &ids).await?;
    for (m, state) in journal.into_values().zip(states) {
        if state.as_ref().is_some_and(|s| m.matches(vault, s)) {
            history.active.push(m.observed);
        } else {
            history.stale.push(m.observed.entry);
        }
    }
    Ok(history)
}

pub(super) fn apply(draft: &mut Draft, vault: Id, edit: &MoveEdit) -> Result<bool, Invalid> {
    let key = key(vault);
    let mut journal = read(draft.get(&key))?;
    match edit {
        MoveEdit::Observe { before, after } => {
            let Some(observed) = after.as_ref().or(before.as_ref()) else {
                return Ok(true);
            };
            let id = &observed.entry;
            let state = draft.get(id).map(Record::state);
            let current = journal
                .get(id)
                .filter(|m| state.as_ref().is_some_and(|s| m.matches(vault, s)))
                .map(|m| &m.observed);
            if current != before.as_deref() {
                return Ok(current == after.as_deref());
            }
            if let Some(next) = after.as_deref() {
                let Some(bound) = state
                    .as_ref()
                    .and_then(|s| BoundMove::bind(vault, next.clone(), s))
                else {
                    return Ok(false);
                };
                journal.insert(id.clone(), bound);
            } else {
                journal.remove(id);
            }
        }
        MoveEdit::Prune(ids) => {
            let before = journal.len();
            for id in ids {
                if journal
                    .get(id)
                    .is_some_and(|m| draft.get(id).is_none_or(|r| !m.matches(vault, &r.state())))
                {
                    journal.remove(id);
                }
            }
            if before == journal.len() {
                return Ok(true);
            }
        }
    }
    let next = (!journal.is_empty()).then(|| {
        let mut row = Record::empty(key.clone());
        row.extra.insert(FIELD.into(), serde_json::json!(journal));
        row
    });
    draft.set(&key, next);
    Ok(true)
}

//! Conditional push acknowledgements. Only a fully matching batch can claim
//! paths, release displaced owners or publish selected ciphertext.
use super::{Draft, Lookup, Reads, Record, Writes};
use crate::store::rows::{StateInput, StateRow, same_snapshot};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PushWrite {
    /// The snapshot the write was prepared from, or `null` for a new entry.
    #[serde(deserialize_with = "Expected::from_host")]
    expected: Expected,
    pub next: StateInput,
    /// The host holds the bytes. The plan only selects which ones to write.
    pub blob: bool,
}

/// Host callers provide an exact JSON snapshot (including field presence). Rust
/// callers retain the typed projection of the same fields through the write.
#[derive(Debug)]
enum Expected {
    Observed(Option<Box<StateRow>>),
    Host(Value),
}

impl Expected {
    fn from_host<'de, D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        Value::deserialize(de).map(Self::Host)
    }

    fn matches(&self, record: Option<&Record>) -> bool {
        match self {
            Self::Host(value) => same_snapshot(record, value),
            Self::Observed(state) => record.map(Record::state).as_ref() == state.as_deref(),
        }
    }

    fn held_path(&self) -> Option<&str> {
        match self {
            Self::Observed(state) => state
                .as_ref()?
                .remote
                .as_ref()
                .filter(|r| !r.deleted)?
                .path
                .as_deref(),
            Self::Host(value) => {
                let remote = &value["remote"];
                (remote["deleted"] == false)
                    .then(|| remote["path"].as_str())
                    .flatten()
            }
        }
    }
}

impl PushWrite {
    pub(crate) fn observed(expected: Option<StateRow>, next: StateInput, blob: bool) -> Self {
        Self {
            expected: Expected::Observed(expected.map(Box::new)),
            next,
            blob,
        }
    }

    // The expected snapshot is checked inside the transaction. An unchanged
    // live path already belongs to this entry and needs no additional lookup.
    fn claimed_path(&self) -> Option<&str> {
        let remote = self.next.remote.as_ref()?;
        let path = remote
            .path
            .as_deref()
            .filter(|p| !remote.deleted && !p.is_empty())?;
        (self.expected.held_path() != Some(path)).then_some(path)
    }
}

pub(super) fn reads(writes: &[PushWrite]) -> Reads {
    Reads::for_entries(
        "commitPush",
        writes.iter().flat_map(|write| {
            let id = Lookup::Id(write.next.entry_id.clone());
            let owner = write
                .claimed_path()
                .map(|path| Lookup::RemotePath(path.to_owned()));
            std::iter::once(id).chain(owner)
        }),
    )
}

pub(super) fn decide(writes: &[PushWrite], mut draft: Draft) -> Option<Writes> {
    let mut blobs = Vec::new();
    for (index, write) in writes.iter().enumerate() {
        let current = draft.get(&write.next.entry_id);
        if !write.expected.matches(current) {
            return None;
        }
        let mut record = Record::from_state(&write.next);
        // A push acknowledges sync state. Other host fields can
        // change independently after the snapshot was read.
        if let Some(current) = current {
            record.extra.clone_from(&current.extra);
        }
        draft.set(&write.next.entry_id, Some(record));
        if write.blob {
            blobs.push(index);
        }
    }
    release_displaced_paths(&mut draft, writes);
    Some(draft.finish(blobs))
}

// A rename or restore can be acknowledged before the former owner's
// pending move or delete. Release only its remote index claim. Its base,
// revision and queued mutation are still needed for targeted recovery.
fn release_displaced_paths(draft: &mut Draft, writes: &[PushWrite]) {
    for (id, previous) in &draft.before {
        let Some(record) = previous else { continue };
        let Some(path) = record.remote_path_key.as_deref() else {
            continue;
        };
        if !record.dirty || !record.local_known || record.local_path_key.as_deref() == Some(path) {
            continue;
        }
        // A batch can swap paths. Never replace an accepted row with its old snapshot.
        if writes.iter().any(|w| w.next.entry_id == *id)
            || !writes.iter().any(|w| w.claimed_path() == Some(path))
        {
            continue;
        }
        let mut displaced = record.clone();
        displaced.remote_path = None;
        draft.after.insert(id.clone(), Some(displaced.normalized()));
    }
}

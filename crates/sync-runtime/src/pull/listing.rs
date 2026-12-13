use super::{Entry, Metadata, State};
use futures_util::{StreamExt, stream};
use std::collections::{HashMap, hash_map::Entry as MapEntry};

// Writes address prepared content by entry ID. A snapshot may repeat a row
// across pages, but two revisions would share the same write payload.
#[derive(Default)]
pub(super) struct SnapshotRevisions(HashMap<String, u64>);

impl SnapshotRevisions {
    /// Validate all revisions before starting any decryption for this page.
    pub fn unseen(
        &mut self,
        states: impl Iterator<Item = State>,
    ) -> Result<Vec<State>, &'static str> {
        let mut unseen = Vec::with_capacity(states.size_hint().0);
        for state in states {
            if self.insert(&state)? {
                unseen.push(state);
            }
        }
        Ok(unseen)
    }

    pub fn insert(&mut self, state: &State) -> Result<bool, &'static str> {
        match self.0.entry(state.entry_id.clone()) {
            MapEntry::Vacant(slot) => {
                slot.insert(state.revision);
                Ok(true)
            }
            MapEntry::Occupied(slot) if *slot.get() == state.revision => Ok(false),
            MapEntry::Occupied(_) => {
                Err("Entry-state snapshot contains conflicting revisions for one entry.")
            }
        }
    }

    pub fn revision(&self, id: &str) -> Option<u64> {
        self.0.get(id).copied()
    }
}

pub(super) async fn decrypt<E>(
    states: Vec<State>,
    concurrency: usize,
    decrypt: impl AsyncFn(&State) -> Result<Metadata, E>,
) -> Result<Vec<Entry>, E> {
    let decrypt = &decrypt;
    // Drain even failed pages before returning the key to the caller. Preserve
    // manifest error order without blocking later workers on an earlier result.
    let mut results = stream::iter(states.into_iter().enumerate())
        .map(|(i, state)| async move {
            let result = decrypt(&state).await.map(|metadata| Entry {
                state,
                metadata,
                context_only: false,
            });
            (i, result)
        })
        .buffer_unordered(concurrency.max(1))
        .collect::<Vec<_>>()
        .await;
    results.sort_unstable_by_key(|r| r.0);
    results.into_iter().map(|r| r.1).collect()
}

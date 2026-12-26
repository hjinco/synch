//! Deferred-file markers and selection cache shared by both transfer protocols.
#![allow(async_fn_in_trait)]
use crate::SessionStore;
use serde::{Deserialize, Serialize};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    rc::Rc,
};
use sync_rules::Exclusion;

#[derive(Clone, Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub entry_id: String,
    pub path: String,
    pub revision: u64,
}

pub trait PathFilter {
    type Error;
    async fn excluded(&self, path: &str) -> Result<bool, Self::Error>;
}
pub trait SelectionStore: PathFilter {
    async fn markers(&self) -> Result<Vec<Marker>, Self::Error>;
    fn needs_scan(&self) -> bool;
    fn remember(&self, pending: bool);
}
pub trait Lookup: PathFilter {
    fn invalid(message: &str) -> Self::Error;
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, Self::Error>;
}
pub trait PullStore: SessionStore {
    async fn markers(&self) -> Result<Vec<Marker>, Self::Error>;
    /// Return one slot per requested ID, in order. A missing marker has its own None slot.
    async fn lookup(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, Self::Error>;

    async fn save(&self, files: &[Marker]) -> Result<(), Self::Error>;
    /// Save only the marker. V3 verifies the installed path against its
    /// base before a move, including when v2 installed the source.
    async fn save_selection(&self, files: &[Marker]) -> Result<(), Self::Error> {
        self.save(files).await
    }
    async fn remove(&self, ids: &[String]) -> Result<(), Self::Error>;
}

/// Presence-only queries avoid materializing full records. A partial response
/// cannot establish that the remaining entries are safe to upload.
pub(crate) fn checked_flags(ids: &[String], flags: Vec<bool>) -> Result<Vec<bool>, &'static str> {
    if flags.len() != ids.len() {
        return Err("Deferred file lookup returned the wrong number of entries");
    }
    Ok(flags)
}

/// Validate a whole batch before caching it or acting on any path claim.
pub(crate) fn checked_markers(
    ids: &[String],
    markers: Vec<Option<Marker>>,
) -> Result<Vec<Option<Marker>>, &'static str> {
    if markers.len() != ids.len() {
        return Err("Incomplete path claims");
    }
    if ids
        .iter()
        .zip(&markers)
        .any(|(id, marker)| marker.as_ref().is_some_and(|m| m.entry_id != *id))
    {
        return Err("Mismatched path claim");
    }
    Ok(markers)
}

/// Only a complete check with no pending replays can skip the next marker scan.
pub(crate) struct SelectionCache<K> {
    checked: RefCell<Option<K>>,
    generation: Cell<u64>,
}

impl<K> Default for SelectionCache<K> {
    fn default() -> Self {
        Self {
            checked: RefCell::new(None),
            generation: Cell::new(0),
        }
    }
}

impl<K> SelectionCache<K> {
    pub fn begin(self: &Rc<Self>, key: Option<K>) -> SelectionCheck<K> {
        SelectionCheck {
            cache: self.clone(),
            key,
            generation: self.generation.get(),
        }
    }

    pub(crate) fn invalidate(&self) {
        self.checked.take();
        // An overlapping check must not reinstate a result invalidated by storage.
        self.generation.set(self.generation.get().wrapping_add(1));
    }
}

pub(crate) struct SelectionCheck<K> {
    cache: Rc<SelectionCache<K>>,
    key: Option<K>,
    generation: u64,
}

impl<K: Clone + PartialEq> SelectionCheck<K> {
    pub fn needs_scan(&self) -> bool {
        self.key.is_none() || *self.cache.checked.borrow() != self.key
    }

    pub fn excluded(&self, decision: Exclusion) -> bool {
        if matches!(decision, Exclusion::Storage(true)) {
            self.cache.invalidate();
        }
        decision.excluded()
    }

    pub fn remember(&self, pending: bool) {
        if pending || self.generation != self.cache.generation.get() {
            self.cache.invalidate();
        } else {
            self.cache.checked.replace(self.key.clone());
        }
    }
}

/// Marker snapshot for one pull. A full scan also identifies files to replay.
#[derive(Default)]
pub(crate) struct DeferredFiles {
    known: HashMap<String, Option<Marker>>,
    included: Vec<String>,
    all: bool,
}
impl DeferredFiles {
    pub async fn load<I: SelectionStore>(io: &I, scan: bool) -> Result<Self, I::Error> {
        let mut s = Self {
            all: scan,
            ..Self::default()
        };
        if scan {
            for file in io.markers().await? {
                if !io.excluded(&file.path).await? {
                    s.included.push(file.entry_id.clone())
                }
                s.known.insert(file.entry_id.clone(), Some(file));
            }
        }
        Ok(s)
    }
    pub(crate) fn included(&self) -> &[String] {
        &self.included
    }

    pub(crate) fn take_included(&mut self) -> Vec<String> {
        std::mem::take(&mut self.included)
    }

    /// A missing marker is cached too. A lookup is only needed for unseen IDs.
    pub(crate) fn needs_lookup(&self, id: &str) -> bool {
        !self.all && !self.known.contains_key(id)
    }

    pub(crate) fn marker(&self, id: &str) -> Option<&Marker> {
        self.known.get(id).and_then(Option::as_ref)
    }

    /// Update the in-memory view only after the store accepted the marker batch.
    pub(crate) fn deferred(&mut self, markers: Vec<Marker>) {
        let ids: HashSet<_> = markers.iter().map(|m| &m.entry_id).collect();
        self.included.retain(|id| !ids.contains(id));
        for marker in markers {
            self.known.insert(marker.entry_id.clone(), Some(marker));
        }
    }

    pub(crate) fn completed(&mut self, completed: &HashSet<String>, removed: &[String]) {
        self.included.retain(|id| !completed.contains(id));
        for id in removed {
            self.known.remove(id);
        }
    }

    pub(crate) fn take_marker(&mut self, id: &str) -> Option<Marker> {
        self.known.remove(id).flatten()
    }
    pub(crate) async fn lookup<I: Lookup>(
        &mut self,
        io: &I,
        ids: Vec<String>,
    ) -> Result<(), I::Error> {
        if self.all || ids.is_empty() {
            return Ok(());
        }
        let files = checked_markers(&ids, io.lookup_markers(&ids).await?)
            .map_err(|_| I::invalid("Missing deferred file lookup."))?;
        self.known.extend(ids.into_iter().zip(files));
        Ok(())
    }
}
pub(crate) async fn has_newly_included_files<I: SelectionStore>(io: &I) -> Result<bool, I::Error> {
    if !io.needs_scan() {
        return Ok(false);
    }
    let found = !DeferredFiles::load(io, true).await?.included.is_empty();
    io.remember(found);
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn marker_presence_requires_one_answer_per_position() {
        let ids = ["a".into(), "a".into(), "b".into()];
        assert_eq!(checked_flags(&[], vec![]).unwrap(), Vec::<bool>::new());
        assert_eq!(
            checked_flags(&ids, vec![true, true, false]).unwrap(),
            [true, true, false]
        );
        assert!(checked_flags(&ids, vec![true, true]).is_err());
        assert!(checked_flags(&ids, vec![false; 4]).is_err());
    }

    #[test]
    fn marker_lookup_preserves_missing_slots_and_rejects_reordering() {
        let ids = ["a".into(), "b".into(), "a".into()];
        let marker = |id: &str| {
            Some(Marker {
                entry_id: id.into(),
                path: "file.md".into(),
                revision: 1,
            })
        };
        assert!(checked_markers(&ids, vec![marker("a"), None, marker("a")]).is_ok());
        assert!(checked_markers(&ids, vec![None, None]).is_err());
        assert!(checked_markers(&ids, vec![None; 4]).is_err());
        assert!(checked_markers(&ids, vec![marker("a"), marker("a"), marker("b")]).is_err());
    }

    #[test]
    fn marker_cache_is_scoped_to_store_and_version_and_invalidated_by_live_aliases() {
        let cache = Rc::new(SelectionCache::default());
        let key = Some(("vault", 1));
        let first = cache.begin(key);
        assert!(first.excluded(Exclusion::Rule(true)));
        first.remember(false);
        assert!(!cache.begin(key).needs_scan());
        assert!(cache.begin(Some(("other", 1))).needs_scan());
        assert!(cache.begin(Some(("vault", 2))).needs_scan());
        assert!(cache.begin(None).needs_scan());

        let overlapping = cache.begin(key);
        let live = cache.begin(key);
        assert!(live.excluded(Exclusion::Storage(true)));
        overlapping.remember(false);
        live.remember(false);
        assert!(cache.begin(key).needs_scan());
    }
}

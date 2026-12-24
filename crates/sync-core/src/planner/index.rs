//! Close an indexed set of affected entries before issuing work. Follow
//! owners on both sides of a move, even across listing pages. An unanswered
//! index query is not an empty slot. Keep the host's preimages for the final
//! conditional write, including any fields the planner cannot interpret.
use super::Planner;
use crate::{EntryId, Observation, scheduler::Error};
use alloc::{
    collections::{BTreeMap, BTreeSet},
    string::String,
    vec::Vec,
};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Key {
    Entry(String),
    Local(String),
    Remote(String),
}

pub struct Names<'a> {
    pub entry: &'a str,
    /// Only visible live paths are unique keys. A tombstone can retain
    /// the original spelling after that name has been reused.
    pub local: Option<&'a str>,
    pub remote: Option<&'a str>,
}

impl Names<'_> {
    fn matches(&self, key: &Key) -> bool {
        match key {
            Key::Entry(id) => self.entry == id,
            Key::Local(name) => self.local == Some(name),
            Key::Remote(name) => self.remote == Some(name),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Invalid {
    Incomplete,
    Mismatch,
    Changed,
}

pub struct Search<R> {
    names: fn(&R) -> Names<'_>,
    pending: BTreeSet<Key>,
    found: BTreeMap<Key, Option<String>>,
    rows: BTreeMap<String, R>,
}

impl Planner {
    /// Include explicit destinations (and any conflict names) which may not
    /// yet occur in either index. No inventory scan is required.
    pub fn affected<R: PartialEq>(
        entries: impl IntoIterator<Item = String>,
        paths: &[&str],
        names: fn(&R) -> Names<'_>,
    ) -> Search<R> {
        let mut search = Search {
            names,
            pending: entries.into_iter().map(Key::Entry).collect(),
            found: BTreeMap::new(),
            rows: BTreeMap::new(),
        };
        for &path in paths {
            search.touch(path);
        }
        search
    }
}

impl<R: PartialEq> Search<R> {
    fn touch(&mut self, name: &str) {
        for key in [Key::Local(name.into()), Key::Remote(name.into())] {
            if !self.found.contains_key(&key) {
                self.pending.insert(key);
            }
        }
    }

    pub fn next(&self, limit: usize) -> impl Iterator<Item = &Key> {
        self.pending.iter().take(limit)
    }

    /// Consume the previous search. Never expose partially accepted pages on
    /// an error. The caller must start over with current store observations.
    pub fn observed(mut self, keys: &[Key], page: Vec<Vec<R>>) -> Result<Self, Invalid> {
        if page.len() != keys.len() {
            return Err(Invalid::Incomplete);
        }
        for (key, mut result) in keys.iter().zip(page) {
            if !self.pending.remove(key) || result.len() > 1 {
                return Err(Invalid::Mismatch);
            }
            let Some(row) = result.pop() else {
                self.found.insert(key.clone(), None);
                continue;
            };
            let identity = (self.names)(&row);
            if !identity.matches(key) {
                return Err(Invalid::Mismatch);
            }
            self.found.insert(key.clone(), Some(identity.entry.into()));
            if let Some(previous) = self.rows.get(identity.entry) {
                if *previous != row {
                    return Err(Invalid::Changed);
                }
            } else {
                for name in [identity.local, identity.remote].into_iter().flatten() {
                    self.touch(name);
                }
                self.rows.insert(identity.entry.into(), row);
            }
        }
        Ok(self)
    }

    pub fn finish(self) -> Result<Component<R>, Invalid> {
        if !self.pending.is_empty() {
            return Err(Invalid::Incomplete);
        }
        // Cross-check *both* directions, including earlier negative reads.
        for (id, row) in &self.rows {
            let n = (self.names)(row);
            for key in [
                n.local.map(|p| Key::Local(p.into())),
                n.remote.map(|p| Key::Remote(p.into())),
            ]
            .into_iter()
            .flatten()
            {
                if self.found.get(&key).and_then(Option::as_ref) != Some(id) {
                    return Err(Invalid::Changed);
                }
            }
            if self
                .found
                .get(&Key::Entry(id.clone()))
                .is_some_and(Option::is_none)
            {
                return Err(Invalid::Changed);
            }
        }
        Ok(Component {
            rows: self.rows,
            found: self.found,
        })
    }
}

pub struct Component<R> {
    rows: BTreeMap<String, R>,
    found: BTreeMap<Key, Option<String>>,
}

impl<R: PartialEq> Component<R> {
    pub fn keys(&self) -> impl Iterator<Item = &Key> {
        self.found.keys()
    }

    pub fn unchanged(&self, key: &Key, current: &[R]) -> bool {
        match (self.found.get(key), current) {
            (Some(None), []) => true,
            (Some(Some(id)), [one]) => self.rows.get(id) == Some(one),
            _ => false,
        }
    }

    /// Use only for verified, fresh observations. Never create a new delivery
    /// scope for a member which still has an outstanding journal.
    pub fn planner(
        &self,
        project: impl Fn(&R) -> Result<(EntryId, Observation), Error>,
    ) -> Result<Planner, Error> {
        Planner::new(
            self.rows
                .values()
                .map(project)
                .collect::<Result<Vec<_>, _>>()?,
        )
    }
}

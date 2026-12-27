//! One coordinator per store. Queue all keys together so overlapping renames
//! cannot deadlock. Never hold a RefCell borrow across a wake or host call.
mod moves;
pub(crate) use moves::MoveTarget;

use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet, VecDeque},
    future::poll_fn,
    rc::{Rc, Weak},
    task::{Poll, Waker},
};
use sync_content::v3::Id;

/// A borrowed validity check tied to the operation that admitted the work.
pub type Check<'a, E> = &'a dyn Fn(&str) -> Result<(), E>;

#[derive(Default, Clone)]
pub(crate) struct Resources {
    pub entries: Vec<String>,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Key {
    Connection,
    Transfer(Id, Id),
    Entry(String),
    Path(String),
}
impl Resources {
    fn keys(&self) -> HashSet<Key> {
        self.entries
            .iter()
            .filter(|s| !s.is_empty())
            .cloned()
            .map(Key::Entry)
            .chain(
                self.paths
                    .iter()
                    .filter(|s| !s.is_empty())
                    .cloned()
                    .map(Key::Path),
            )
            .collect()
    }
}

struct Waiter {
    order: u64,
    waker: RefCell<Option<Waker>>,
}

#[derive(Default)]
struct State {
    edits: sync_vault_store::Edits,
    next_order: u64,
    queues: HashMap<Key, VecDeque<Rc<Waiter>>>,
    active: HashSet<Key>,
    // A PUT already knows its keys. Index those directly so unrelated
    // writes do not accumulate in every concurrent upload's watch.
    upload_claims: HashMap<Key, u64>,
    // The last completed journal pass can leave an excluded install or
    // merge in place even when the entry's other path is included.
    deferred_recovery: HashSet<String>,
    // A scan may have skipped the old and new names of an unconfirmed edit.
    // Keep the obligation across socket changes and cancelled scans.
    rescan: Option<Rc<()>>,
    // Only active uploads need a token. An event invalidates it
    // before waiting for memory or a file lock to compute the new digest.
    upload_watches: HashMap<String, (Id, Option<f64>)>,
    // Keep the destination attached to its owner through the receipt
    // rescan, even when the published name has been reused.
    deferred_moves: HashMap<String, moves::DeferredMove>,
    journal: moves::journal::Journal,
    // An explicit watcher can arrive after a scan recorded a create
    // and a deletion. Keep each candidate only while the draft is pending.
    scanned_moves: HashMap<String, ScannedMove>,
    // Multiple moves can target the same name before the next scan.
    // Older receipts must not replace a newer edit's digest.
    unclaimed: HashMap<String, HashSet<String>>,
    pending: Vec<Weak<HashSet<Key>>>,
    watches: Vec<Weak<RefCell<HashSet<Key>>>>,
    polls: Vec<Weak<PollWatch>>,
}

pub(crate) struct ScannedMove {
    pub(crate) draft: String,
    pub(crate) path: String,
    pub(crate) hash: String,
    pub(crate) deletion: Id,
}

impl State {
    fn rescan_path(&mut self, path: String, hash: String) {
        self.unclaimed.entry(path).or_default().insert(hash);
        self.rescan = Some(Rc::new(()));
    }
}

/// Keys must identify a store without retaining it. Only attached runtimes and
/// outstanding operations keep the queues alive, including across reattachment.
pub struct Coordinators<K>(Vec<(K, Weak<RefCell<State>>)>);

impl<K> Default for Coordinators<K> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<K: PartialEq> Coordinators<K> {
    pub fn for_store(&mut self, key: K) -> Coordinator {
        self.0.retain(|(_, state)| state.strong_count() != 0);
        if let Some(state) = self
            .0
            .iter()
            .find(|(id, _)| *id == key)
            .and_then(|(_, state)| state.upgrade())
        {
            return Coordinator(state);
        }
        let coordinator = Coordinator::default();
        self.0.push((key, Rc::downgrade(&coordinator.0)));
        coordinator
    }
}

#[derive(Default, Clone)]
pub struct Coordinator(Rc<RefCell<State>>);

/// A pull can install a file that disappears again before the next poll.
/// Remember whether a polled path was locked, without retaining the paths of
/// every ordinary edit between scans.
pub struct PollWatch {
    config_dir: String,
    changed: Cell<bool>,
}

impl PollWatch {
    pub fn changed(&self) -> bool {
        self.changed.get()
    }

    fn observe(&self, keys: &HashSet<Key>) {
        if keys.iter().any(|key| {
            matches!(key, Key::Path(path) if
                sync_rules::hidden(path) || path.split('/').next() == Some(self.config_dir.as_str())
            )
        }) {
            self.changed.set(true);
        }
    }
}

impl Coordinator {
    pub fn edits(&self) -> sync_vault_store::Edits {
        self.0.borrow().edits.clone()
    }

    pub fn watch_poll(&self, config_dir: &str) -> Rc<PollWatch> {
        let mut state = self.0.borrow_mut();
        let watch = Rc::new(PollWatch {
            config_dir: config_dir.to_owned(),
            changed: Cell::new(false),
        });
        watch.observe(&state.active);
        state.polls.retain(|w| w.strong_count() != 0);
        state.polls.push(Rc::downgrade(&watch));
        watch
    }

    pub(crate) fn scanned_deletion(&self, draft: &str, path: &str, hash: &str) -> Option<Id> {
        let state = self.0.borrow();
        let candidate = state.scanned_moves.get(draft)?;
        (candidate.path == path && candidate.hash == hash).then_some(candidate.deletion)
    }

    pub(crate) fn deferred_recovery(&self, ids: HashSet<String>) {
        self.0.borrow_mut().deferred_recovery = ids;
    }

    pub(crate) fn recovery_pending(&self, id: &str) -> bool {
        self.0.borrow().deferred_recovery.contains(id)
    }

    pub(crate) fn watch_upload<'a>(&'a self, path: &'a str, upload: Id) -> UploadWatch<'a> {
        self.0
            .borrow_mut()
            .upload_watches
            .insert(path.to_owned(), (upload, None));
        UploadWatch {
            coordinator: self,
            path,
            upload,
        }
    }

    pub(crate) fn observed_mtime(&self, path: &str, upload: Id) -> Option<f64> {
        let (id, mtime) = *self.0.borrow().upload_watches.get(path)?;
        mtime.filter(|_| id == upload)
    }

    pub(crate) fn invalidate_upload(&self, path: &str) {
        self.0.borrow_mut().upload_watches.remove(path);
    }

    pub(crate) fn request_rescan(&self) {
        self.0.borrow_mut().rescan = Some(Rc::new(()));
    }

    // A scan overlapping a store write can still see the old claims.
    // Publish the request once the write finishes or gets cancelled.
    pub(crate) fn rescan_after_write(&self) -> impl Drop + '_ {
        struct Rescan<'a>(&'a Coordinator);
        impl Drop for Rescan<'_> {
            fn drop(&mut self) {
                self.0.request_rescan();
            }
        }
        Rescan(self)
    }

    pub(crate) fn rescan_path(&self, path: &str, hash: &str) {
        self.0
            .borrow_mut()
            .rescan_path(path.to_owned(), hash.to_owned());
    }

    pub(crate) async fn rescan_if_needed<E>(
        &self,
        scan: impl AsyncFnOnce() -> Result<(), E>,
    ) -> Result<bool, E> {
        let Some(request) = self.0.borrow().rescan.clone() else {
            return Ok(false);
        };
        scan().await?;
        let mut state = self.0.borrow_mut();
        if state
            .rescan
            .as_ref()
            .is_some_and(|r| Rc::ptr_eq(r, &request))
        {
            state.rescan = None;
            state.unclaimed.clear();
            state.deferred_moves.retain(|_, m| m.waiting);
        }
        Ok(true)
    }

    pub(crate) fn same_store(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.0, &other.0)
    }
}

pub(crate) struct UploadWatch<'a> {
    coordinator: &'a Coordinator,
    path: &'a str,
    upload: Id,
}

impl UploadWatch<'_> {
    pub(crate) fn current(&self) -> bool {
        self.coordinator
            .0
            .borrow()
            .upload_watches
            .get(self.path)
            .is_some_and(|(id, _)| *id == self.upload)
    }

    pub(crate) fn observed(&self, mtime: f64) {
        let mut state = self.coordinator.0.borrow_mut();
        if let Some((id, observed)) = state.upload_watches.get_mut(self.path)
            && *id == self.upload
        {
            *observed = Some(mtime);
        }
    }
}

impl Drop for UploadWatch<'_> {
    fn drop(&mut self) {
        // A cancelled attempt must not invalidate the next one at this path.
        if self.current() {
            self.coordinator.invalidate_upload(self.path);
        }
    }
}

#[derive(Clone)]
pub(crate) struct Watch {
    coordinator: Coordinator,
    changed: Rc<RefCell<HashSet<Key>>>,
}

impl Watch {
    pub(crate) fn remember_move(&self, edit: ScannedMove) {
        self.coordinator
            .0
            .borrow_mut()
            .scanned_moves
            .insert(edit.draft.clone(), edit);
    }

    pub(crate) fn retain_moves<'a>(&self, drafts: impl Iterator<Item = &'a str>) {
        let mut state = self.coordinator.0.borrow_mut();
        let moves = &mut state.scanned_moves;
        if moves.is_empty() {
            return;
        }
        let live: HashSet<_> = drafts.filter(|id| moves.contains_key(*id)).collect();
        let changed = self.changed.borrow();
        moves.retain(|id, _| {
            live.contains(id.as_str()) || changed.contains(&Key::Entry(id.clone()))
        });
    }

    pub(crate) fn recovery_pending(&self, id: &str) -> bool {
        self.coordinator.recovery_pending(id)
    }

    pub(crate) fn request(&self, resources: Resources) -> Request {
        self.coordinator.request(resources, Some(self))
    }

    // Dispatch cannot wait under a lock across network I/O. A local writer
    // may still be discovering owners when the last delete check runs.
    pub fn can_dispatch(&self, resources: &Resources) -> bool {
        let keys = resources.keys();
        let state = self.coordinator.0.borrow();
        self.changed.borrow().is_disjoint(&keys)
            && keys.iter().all(|k| !state.queues.contains_key(k))
            && state
                .pending
                .iter()
                .filter_map(Weak::upgrade)
                .all(|p| p.is_disjoint(&keys))
    }

    pub fn current(&self, resources: &Resources) -> bool {
        self.changed.borrow().is_disjoint(&resources.keys())
    }

    pub(crate) async fn acquire(&self, resources: &Resources) -> Option<Guard> {
        self.acquire_with(resources, None).await
    }

    // Recheck both discovery and any earlier preparation after waiting for
    // the keys. A stale request must leave other watches untouched.
    async fn acquire_with(&self, resources: &Resources, prepared: Option<&Watch>) -> Option<Guard> {
        let guard = self.coordinator.enqueue(resources.keys()).await;
        if std::iter::once(self).chain(prepared).any(|watch| {
            !self.coordinator.same_store(&watch.coordinator)
                || !watch.changed.borrow().is_disjoint(&guard.keys)
        }) {
            return None;
        }
        Some(guard.activate())
    }
}

// Dropping a waiting future must unlink its ticket too, without allowing
// later writers to bypass an earlier writer on another key.
#[must_use]
pub(crate) struct Guard {
    coordinator: Coordinator,
    keys: HashSet<Key>,
    ticket: Rc<Waiter>,
    active: bool,
}

impl Guard {
    pub(crate) fn release_for_upload(self) -> UploadClaim {
        let order = self.ticket.order;
        let mut state = self.coordinator.0.borrow_mut();
        for key in &self.keys {
            state.upload_claims.insert(key.clone(), order);
        }
        UploadClaim {
            coordinator: self.coordinator.clone(),
            keys: self.keys.clone(),
            order,
        }
    }

    // Only file locks invalidate observations. Binding and transfer tickets
    // use the same queues but never activate their keys.
    fn activate(mut self) -> Self {
        let mut state = self.coordinator.0.borrow_mut();
        for key in &self.keys {
            state.upload_claims.remove(key);
        }
        state.active.extend(self.keys.iter().cloned());
        for changed in state.watches.iter().filter_map(Weak::upgrade) {
            changed.borrow_mut().extend(self.keys.iter().cloned());
        }
        state.polls.retain(|weak| {
            let Some(poll) = weak.upgrade() else {
                return false;
            };
            poll.observe(&self.keys);
            !poll.changed()
        });
        drop(state);
        self.active = true;
        self
    }
}

pub(crate) struct UploadClaim {
    coordinator: Coordinator,
    keys: HashSet<Key>,
    order: u64,
}

impl UploadClaim {
    pub(crate) fn current(&self) -> bool {
        let state = self.coordinator.0.borrow();
        self.keys
            .iter()
            .all(|k| state.upload_claims.get(k) == Some(&self.order))
    }

    pub(crate) async fn reacquire(self) -> (Guard, bool) {
        let guard = self.coordinator.enqueue(self.keys.clone()).await;
        let current = self.current();
        (guard.activate(), current)
    }
}

impl Drop for UploadClaim {
    fn drop(&mut self) {
        let mut state = self.coordinator.0.borrow_mut();
        for key in &self.keys {
            if state.upload_claims.get(key) == Some(&self.order) {
                state.upload_claims.remove(key);
            }
        }
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        let mut wake = vec![];
        {
            let mut state = self.coordinator.0.borrow_mut();
            for key in &self.keys {
                if self.active {
                    state.active.remove(key);
                    if let Key::Entry(entry) = key {
                        state.released_move(entry);
                    }
                }
                let queue = state.queues.get_mut(key).unwrap();
                if Rc::ptr_eq(&queue[0], &self.ticket) {
                    queue.pop_front();
                    if let Some(next) = queue.front() {
                        if let Some(waker) = next.waker.borrow_mut().take() {
                            wake.push((next.order, waker));
                        }
                    } else {
                        state.queues.remove(key);
                    }
                } else {
                    queue.retain(|t| !Rc::ptr_eq(t, &self.ticket));
                }
            }
        }
        // A rename can release several independent queues together. Keep
        // the order of their wakeups independent of the randomized key set.
        wake.sort_unstable_by_key(|(order, _)| *order);
        for (_, waker) in wake {
            waker.wake();
        }
    }
}

impl Coordinator {
    pub(crate) fn watch(&self) -> Watch {
        let mut state = self.0.borrow_mut();
        let changed = Rc::new(RefCell::new(state.active.clone()));
        state.watches.retain(|w| w.strong_count() != 0);
        state.watches.push(Rc::downgrade(&changed));
        Watch {
            coordinator: self.clone(),
            changed,
        }
    }

    // Reserve before returning the future so two opens keep their call order.
    // Connection binding is independent of file locks and path watches.
    pub(crate) fn binding(&self) -> impl Future<Output = Guard> + use<> {
        self.enqueue(HashSet::from([Key::Connection]))
    }

    // A detached host request may outlive its store wrapper. Order a PUT
    // and its cancellation by vault and transfer, independent of file locks.
    pub(crate) fn transfer(vault: Id, id: Id) -> impl Future<Output = Guard> + use<> {
        thread_local! {
            static TRANSFERS: Coordinator = Coordinator::default();
        }
        TRANSFERS.with(|queue| queue.enqueue(HashSet::from([Key::Transfer(vault, id)])))
    }

    // Called while holding the binding at the front of this queue.
    pub(crate) fn has_waiting_binding(&self) -> bool {
        self.0
            .borrow()
            .queues
            .get(&Key::Connection)
            .is_some_and(|queue| queue.len() > 1)
    }

    fn enqueue(&self, keys: HashSet<Key>) -> impl Future<Output = Guard> + use<> {
        let guard = {
            let mut state = self.0.borrow_mut();
            let guard = Guard {
                coordinator: self.clone(),
                keys,
                ticket: Rc::new(Waiter {
                    order: state.next_order,
                    waker: RefCell::default(),
                }),
                active: false,
            };
            state.next_order = state.next_order.wrapping_add(1);
            for key in &guard.keys {
                state
                    .queues
                    .entry(key.clone())
                    .or_default()
                    .push_back(guard.ticket.clone());
            }
            guard
        };
        async move {
            poll_fn(|cx| {
                let state = guard.coordinator.0.borrow();
                if guard
                    .keys
                    .iter()
                    .all(|k| Rc::ptr_eq(&state.queues[k][0], &guard.ticket))
                {
                    Poll::Ready(())
                } else {
                    *guard.ticket.waker.borrow_mut() = Some(cx.waker().clone());
                    Poll::Pending
                }
            })
            .await;
            guard
        }
    }

    pub(crate) async fn acquire(&self, resources: &Resources) -> Guard {
        self.enqueue(resources.keys()).await.activate()
    }

    // Register synchronously, before the executor schedules the first lookup.
    pub(crate) fn request(&self, resources: Resources, prepared: Option<&Watch>) -> Request {
        let keys = Rc::new(resources.keys());
        let mut state = self.0.borrow_mut();
        state.pending.retain(|p| p.strong_count() != 0);
        state.pending.push(Rc::downgrade(&keys));
        Request {
            coordinator: self.clone(),
            resources,
            prepared: prepared.cloned(),
            _keys: keys,
        }
    }
}

#[must_use]
pub(crate) struct Request {
    coordinator: Coordinator,
    resources: Resources,
    prepared: Option<Watch>,
    _keys: Rc<HashSet<Key>>,
}

impl Request {
    /// Only discovery can be repeated. Return the guard before any partial write.
    pub async fn resolve<S: Store>(self, store: &S) -> Result<Guard, S::Error> {
        let prepared = self.prepared.as_ref();
        let mut remaining = RETRIES;
        loop {
            let discovery = self.coordinator.watch();
            let resources = match discover(store, &self.resources).await {
                Ok(r) => r,
                Err(e) if remaining > 0 && store.changed(&e) => {
                    remaining -= 1;
                    continue;
                }
                Err(e) => return Err(e),
            };
            if let Some(guard) = discovery.acquire_with(&resources, prepared).await {
                return Ok(guard);
            }
            if remaining == 0 || prepared.is_some_and(|w| !w.current(&resources)) {
                return Err(store.stale());
            }
            remaining -= 1;
        }
    }
}

#[allow(async_fn_in_trait)]
pub trait Store {
    type Error;
    async fn owner(&self, path: &str) -> Result<Option<String>, Self::Error>;
    async fn path(&self, entry: &str) -> Result<Option<String>, Self::Error>;
    fn stale(&self) -> Self::Error;
    fn changed(&self, error: &Self::Error) -> bool;
}

async fn discover<S: Store>(store: &S, requested: &Resources) -> Result<Resources, S::Error> {
    let mut entries = requested.entries.clone();
    let mut paths = requested.paths.clone();
    let mut seen = HashSet::new();
    for path in &requested.paths {
        if !path.is_empty()
            && seen.insert(path)
            && let Some(id) = store.owner(path).await?
        {
            entries.push(id);
        }
    }
    let mut seen = HashSet::new();
    for id in &entries {
        if !id.is_empty()
            && seen.insert(id)
            && let Some(path) = store.path(id).await?
        {
            paths.push(path);
        }
    }
    Ok(Resources { entries, paths })
}

pub(crate) const RETRIES: usize = 2;

pub(crate) async fn retry<T, E>(
    mut work: impl AsyncFnMut() -> Result<T, E>,
    changed: impl Fn(&E) -> bool,
) -> Result<T, E> {
    let mut remaining = RETRIES;
    loop {
        match work().await {
            Err(e) if remaining > 0 && changed(&e) => remaining -= 1,
            result => return result,
        }
    }
}

#[cfg(test)]
mod tests;

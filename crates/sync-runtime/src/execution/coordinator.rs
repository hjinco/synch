//! One coordinator per store. Queue all keys together so overlapping renames
//! cannot deadlock. Never hold a RefCell borrow across a wake or host call.
mod discovery;
mod moves;
mod scans;
mod uploads;

pub use discovery::Store;
pub(crate) use discovery::{RETRIES, Request, retry};
pub(crate) use moves::MoveTarget;
pub(crate) use scans::ScannedMove;
use scans::Scans;
pub(crate) use uploads::UploadWatch;
use uploads::Uploads;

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
    locks: RefCell<Locks>,
    scans: RefCell<Scans>,
    uploads: Uploads,
}

#[derive(Default)]
struct Locks {
    next_order: u64,
    queues: HashMap<Key, VecDeque<Rc<Waiter>>>,
    active: HashSet<Key>,
    // A PUT already knows its keys. Index those directly so unrelated
    // writes do not accumulate in every concurrent upload's watch.
    upload_claims: HashMap<Key, u64>,
    pending: Vec<Weak<HashSet<Key>>>,
    watches: Vec<Weak<RefCell<HashSet<Key>>>>,
    polls: Vec<Weak<PollWatch>>,
}

/// Keys must identify a store without retaining it. Only attached runtimes and
/// outstanding operations keep the queues alive, including across reattachment.
pub struct Coordinators<K>(Vec<(K, Weak<State>)>);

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
            return Coordinator(state, Default::default());
        }
        let coordinator = Coordinator::default();
        self.0.push((key, Rc::downgrade(&coordinator.0)));
        coordinator
    }
}

#[derive(Default, Clone)]
pub struct Coordinator(Rc<State>, sync_trace::Scope);

impl Coordinator {
    // The lock registry can be shared by multiple attachments. Bind the
    // observer to this handle only, never to the shared lock state.
    pub(crate) fn with_trace(mut self, scope: sync_trace::Scope) -> Self {
        self.1 = scope;
        self
    }

    pub fn trace(&self) -> &sync_trace::Scope {
        &self.1
    }
}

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
        self.0.edits.clone()
    }

    pub fn watch_poll(&self, config_dir: &str) -> Rc<PollWatch> {
        let mut state = self.0.locks.borrow_mut();
        let watch = Rc::new(PollWatch {
            config_dir: config_dir.to_owned(),
            changed: Cell::new(false),
        });
        watch.observe(&state.active);
        state.polls.retain(|w| w.strong_count() != 0);
        state.polls.push(Rc::downgrade(&watch));
        watch
    }

    pub(crate) fn same_store(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.0, &other.0)
    }
}

#[derive(Clone)]
pub(crate) struct Watch {
    coordinator: Coordinator,
    changed: Rc<RefCell<HashSet<Key>>>,
}

impl Watch {
    pub(crate) fn request(&self, resources: Resources) -> Request {
        self.coordinator.request(resources, Some(self))
    }

    // Dispatch cannot wait under a lock across network I/O. A local writer
    // may still be discovering owners when the last delete check runs.
    pub fn can_dispatch(&self, resources: &Resources) -> bool {
        let keys = resources.keys();
        let state = self.coordinator.0.locks.borrow();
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
        let mut state = self.coordinator.0.locks.borrow_mut();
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
        let mut state = self.coordinator.0.locks.borrow_mut();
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
        let state = self.coordinator.0.locks.borrow();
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
        let mut state = self.coordinator.0.locks.borrow_mut();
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
            let mut state = self.coordinator.0.locks.borrow_mut();
            for key in &self.keys {
                if self.active {
                    state.active.remove(key);
                    if let Key::Entry(entry) = key {
                        self.coordinator.0.scans.borrow_mut().released_move(entry);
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
        let mut state = self.0.locks.borrow_mut();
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
            .locks
            .borrow()
            .queues
            .get(&Key::Connection)
            .is_some_and(|queue| queue.len() > 1)
    }

    fn enqueue(&self, keys: HashSet<Key>) -> impl Future<Output = Guard> + use<> {
        let guard = {
            let mut state = self.0.locks.borrow_mut();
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
                let state = guard.coordinator.0.locks.borrow();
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
}

#[cfg(test)]
mod tests;

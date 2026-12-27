//! Discover all path and entry owners before taking a lock. Register the
//! requested keys immediately so dispatch sees writers still in discovery.
use super::{Coordinator, Guard, Key, Resources, Watch};
use std::{collections::HashSet, rc::Rc};

impl Coordinator {
    // Register synchronously, before the executor schedules the first lookup.
    pub(crate) fn request(&self, resources: Resources, prepared: Option<&Watch>) -> Request {
        let keys = Rc::new(resources.keys());
        let mut state = self.0.locks.borrow_mut();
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

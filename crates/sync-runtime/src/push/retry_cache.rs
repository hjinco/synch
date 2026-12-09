//! Index of optional ciphertext held by the host. Evict oldest first, before
//! the host tries to reserve memory, so caching never waits on an active upload.
use std::collections::{BTreeMap, HashMap};

struct Entry<K> {
    scope: K,
    size: u64,
    order: u64,
}

pub struct RetryCache<K> {
    limit: u64,
    retained: u64,
    next: u64,
    entries: HashMap<String, Entry<K>>,
    order: BTreeMap<u64, String>,
}

impl<K: PartialEq> RetryCache<K> {
    pub fn new(limit: u64) -> Self {
        Self {
            limit,
            retained: 0,
            next: 0,
            entries: HashMap::new(),
            order: BTreeMap::new(),
        }
    }

    pub fn matches(&self, id: &str, scope: &K) -> bool {
        self.entries
            .get(id)
            .is_some_and(|entry| &entry.scope == scope)
    }

    pub fn remove(&mut self, id: &str) {
        if let Some(entry) = self.entries.remove(id) {
            self.order.remove(&entry.order);
            self.retained -= entry.size;
        }
    }

    /// The host releases replaced entries first and removes the new index
    /// entry if its shared memory reservation fails.
    pub fn insert(&mut self, id: String, scope: K, size: u64) -> Option<Vec<String>> {
        self.remove(&id);
        if size > self.limit {
            return None;
        }
        let mut evicted = Vec::new();
        while self.retained > self.limit - size {
            let (_, oldest) = self.order.pop_first()?;
            self.remove(&oldest);
            evicted.push(oldest);
        }
        let order = self.next;
        self.next += 1;
        self.order.insert(order, id.clone());
        self.entries.insert(id, Entry { scope, size, order });
        self.retained += size;
        Some(evicted)
    }
}

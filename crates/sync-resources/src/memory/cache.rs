//! Each runtime has its own ciphertext cache. A shared byte budget
//! reclaims the oldest entry across all bindings before queuing active work.
use super::{AdmissionMetrics, Budget};
use std::collections::{BTreeMap, HashMap};

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct CacheId(u64);

struct Entry<K, V> {
    scope: K,
    value: V,
    size: u64,
    order: u64,
}

pub(super) struct Cache<K, V> {
    limit: u64,
    retained: u64,
    entries: HashMap<String, Entry<K, V>>,
    order: BTreeMap<u64, String>,
}

impl<K, V> Cache<K, V> {
    fn remove(&mut self, id: &str) -> Option<V> {
        let entry = self.entries.remove(id)?;
        self.order.remove(&entry.order);
        self.retained -= entry.size;
        Some(entry.value)
    }

    fn evict(&mut self, metrics: Option<&mut AdmissionMetrics>) {
        let (_, id) = self.order.pop_first().expect("nonempty cache");
        let entry = self.entries.remove(&id).expect("indexed entry");
        self.retained -= entry.size;
        if let Some(metrics) = metrics {
            metrics.evictions = metrics.evictions.saturating_add(1);
        }
    }
}

impl<K: PartialEq, V> Budget<K, V> {
    pub fn open_cache(&mut self, limit: u64) -> CacheId {
        let id = CacheId(self.next);
        self.next += 1;
        self.caches.insert(
            id,
            Cache {
                limit,
                retained: 0,
                entries: HashMap::new(),
                order: BTreeMap::new(),
            },
        );
        id
    }

    pub fn close_cache(&mut self, cache: CacheId) {
        self.caches.remove(&cache);
    }

    pub(super) fn cached_bytes(&self) -> f64 {
        self.caches.values().map(|c| c.retained as f64).sum()
    }

    pub fn cached(&self, cache: CacheId, id: &str, scope: &K) -> Option<&V> {
        let entry = self.caches.get(&cache)?.entries.get(id)?;
        (&entry.scope == scope).then_some(&entry.value)
    }

    pub fn take(&mut self, cache: CacheId, id: &str, scope: &K) -> Option<V> {
        self.cached(cache, id, scope)?;
        self.caches.get_mut(&cache)?.remove(id)
    }

    pub fn forget(&mut self, cache: CacheId, id: &str) {
        if let Some(cache) = self.caches.get_mut(&cache) {
            cache.remove(id);
        }
    }

    pub(super) fn evict_all(&mut self) {
        for cache in self.caches.values_mut() {
            while !cache.entries.is_empty() {
                cache.evict(self.metrics.as_deref_mut());
            }
        }
    }

    pub(super) fn make_room(&mut self, bytes: f64) -> bool {
        while self.reserved() + bytes > self.limit {
            let oldest = self
                .caches
                .values_mut()
                .filter_map(|cache| Some((*cache.order.first_key_value()?.0, cache)))
                .min_by_key(|(order, _)| *order);
            let Some((_, cache)) = oldest else {
                return false;
            };
            cache.evict(self.metrics.as_deref_mut());
        }
        true
    }

    pub fn cache(&mut self, cache: CacheId, id: String, scope: K, value: &V, size: u64)
    where
        V: Clone,
    {
        self.cache_with(cache, id, scope, || value.clone(), size);
    }

    pub fn cache_with(
        &mut self,
        cache: CacheId,
        id: String,
        scope: K,
        value: impl FnOnce() -> V,
        size: u64,
    ) {
        if !self.waiting.is_empty() || self.mode == super::Mode::Exclusive {
            return;
        }
        let available = self.limit - self.reserved();
        let Some(cache) = self.caches.get_mut(&cache) else {
            return;
        };
        let capacity = (available + cache.retained as f64).min(cache.limit as f64);
        cache.remove(&id);
        if id.is_empty() || size == 0 || size as f64 > capacity {
            return;
        }
        while cache.retained > capacity as u64 - size {
            cache.evict(self.metrics.as_deref_mut());
        }
        let order = self.next;
        self.next += 1;
        cache.order.insert(order, id.clone());
        cache.entries.insert(
            id,
            Entry {
                scope,
                value: value(),
                size,
                order,
            },
        );
        cache.retained += size;
        self.record_charge();
    }
}

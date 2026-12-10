//! Byte admission is shared by transfers, hashing, recovery and optional caches.
use std::collections::{HashMap, VecDeque};

mod admission;
use admission::Slot;
use admission::{Lease, SharedBudget};
mod shared;
pub use shared::{ByteBudget, ContentReservation, RetryCache};
mod cache;
use cache::Cache;
use cache::CacheId;

/// Working memory for a download: the envelope, plaintext and a copy.
pub fn blob_working_bytes(stored: f64) -> f64 {
    3.0 * stored
}

pub fn budget(total: Option<f64>, mobile: bool) -> f64 {
    let ceiling = if mobile { 128.0 } else { 512.0 } * 1024.0 * 1024.0;
    match total.filter(|n| n.is_finite() && *n > 0.0) {
        Some(total) => (total * if mobile { 0.1 } else { 0.2 })
            .floor()
            .clamp(1.0, ceiling),
        None => ceiling,
    }
}

fn count(bytes: f64) -> Result<f64, &'static str> {
    if bytes.is_finite() && bytes >= 0.0 {
        Ok(bytes.floor())
    } else {
        Err("Byte reservations must be finite and non-negative.")
    }
}

pub const RETRY_CACHE_BYTES: u64 = 8 * 1024 * 1024;

/// K identifies the scope in which V can be reused.
/// Only active work may wait, and a nonempty queue never coexists with idle bytes.
struct Budget<K, V> {
    limit: f64,
    reserved: f64,
    active: usize,
    waiting: VecDeque<(f64, Slot)>,
    caches: HashMap<CacheId, Cache<K, V>>,
    next: u64,
}

impl<K: PartialEq, V> Budget<K, V> {
    pub fn new(limit: f64) -> Result<Self, &'static str> {
        Ok(Self {
            limit: count(limit)?,
            reserved: 0.0,
            active: 0,
            waiting: VecDeque::new(),
            caches: HashMap::new(),
            next: 0,
        })
    }

    pub fn exclusive_size(&self) -> f64 {
        self.limit + 1.0
    }

    pub fn reserved(&self) -> f64 {
        self.reserved + self.cached_bytes()
    }

    pub fn pending(&self) -> usize {
        self.waiting.len()
    }
}

pub const FILE_CHUNK_BYTES: u32 = 4 * 1024 * 1024;

pub fn should_stream(size: f64) -> bool {
    size > f64::from(FILE_CHUNK_BYTES)
}

#[cfg(test)]
mod budget_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_only_when_a_file_exceeds_one_chunk() {
        let chunk = f64::from(FILE_CHUNK_BYTES);
        assert!(!should_stream(chunk));
        assert!(should_stream(chunk + 1.0));
    }
}

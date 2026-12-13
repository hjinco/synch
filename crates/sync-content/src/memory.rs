//! Byte admission is shared by transfers, hashing, recovery and optional caches.
use std::collections::{HashMap, VecDeque};

mod admission;
use admission::Slot;
use admission::{Lease, SharedBudget};
mod shared;
pub use shared::{ByteBudget, CiphertextCache, ContentReservation};
mod cache;
use cache::Cache;
use cache::CacheId;

pub use crate::blob::download_working_bytes as blob_working_bytes;

/// Memory held by an active content operation. If the handle is cloneable,
/// releasing it invalidates every clone, including those held by suspended work.
pub trait Reservation {
    type Error;
    /// Charge growth without waiting on other buffers held by this operation.
    fn retain(&self, bytes: f64) -> Result<(), Self::Error>;
    fn release(&self);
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

#[cfg(test)]
mod budget_tests;

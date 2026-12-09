//! Byte admission is shared by transfers, hashing, recovery and optional caches.
use std::collections::{HashMap, VecDeque};

mod cache;
use cache::Cache;
pub use cache::CacheId;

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

/// W is the waiting caller. K identifies the scope in which V can be reused.
/// Only active work may wait, and a nonempty queue never coexists with idle bytes.
pub struct Budget<W, K, V> {
    limit: f64,
    reserved: f64,
    active: usize,
    waiting: VecDeque<(f64, W)>,
    caches: HashMap<CacheId, Cache<K, V>>,
    next: u64,
}

impl<W, K: PartialEq, V> Budget<W, K, V> {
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

    pub fn acquire(
        &mut self,
        bytes: f64,
        waiter: W,
    ) -> Result<Vec<(W, Reservation)>, &'static str> {
        self.waiting.push_back((count(bytes)?, waiter));
        // Only a new head can change admission. Later callers wait behind it.
        Ok(if self.waiting.len() == 1 {
            self.drain()
        } else {
            Vec::new()
        })
    }

    pub fn cancel(&mut self) -> Vec<W> {
        self.caches.clear();
        self.waiting.drain(..).map(|(_, waiter)| waiter).collect()
    }

    fn drain(&mut self) -> Vec<(W, Reservation)> {
        let mut ready = Vec::new();
        while let Some(&(bytes, _)) = self.waiting.front() {
            let fits = self.make_room(bytes);
            // Even a zero-byte holder prevents exclusive admission.
            if self.active != 0 && !fits {
                break;
            }
            let (_, waiter) = self.waiting.pop_front().unwrap();
            self.active += 1;
            self.reserved += bytes;
            ready.push((
                waiter,
                Reservation {
                    size: bytes,
                    retained: 0.0,
                },
            ));
        }
        ready
    }

    // An admitted operation can grow beyond its estimate without waiting on itself.
    pub fn retain(&mut self, held: &mut Reservation, bytes: f64) -> Result<(), &'static str> {
        if !(0.0..=crate::MAX_SAFE_INTEGER as f64).contains(&bytes) || bytes.fract() != 0.0 {
            return Err("Invalid retained byte count.");
        }
        held.retained += bytes;
        if held.retained > held.size {
            self.reserved += held.retained - held.size;
            held.size = held.retained;
            self.make_room(0.0);
        }
        Ok(())
    }

    pub fn release(&mut self, held: Reservation) -> Vec<(W, Reservation)> {
        self.active -= 1;
        self.reserved -= held.size;
        self.drain()
    }
}

#[must_use = "release the reservation when the last consumer finishes"]
pub struct Reservation {
    size: f64,
    retained: f64,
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

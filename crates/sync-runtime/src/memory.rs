//! Byte admission is shared by transfers, hashing, recovery and optional caches.
use std::collections::VecDeque;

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

pub struct Budget {
    limit: f64,
    reserved: f64,
    active: usize,
    waiting: VecDeque<f64>,
}

impl Budget {
    pub fn new(limit: f64) -> Result<Self, &'static str> {
        Ok(Self {
            limit: count(limit)?,
            reserved: 0.0,
            active: 0,
            waiting: VecDeque::new(),
        })
    }

    pub fn reserved(&self) -> f64 {
        self.reserved
    }

    fn admit(&mut self, bytes: f64) -> bool {
        // One oversized file can run alone, even when its size exceeds the budget.
        if self.active != 0 && self.reserved + bytes > self.limit {
            return false;
        }
        self.active += 1;
        self.reserved += bytes;
        true
    }

    pub fn acquire(&mut self, bytes: f64, wait: bool) -> Result<bool, &'static str> {
        let bytes = count(bytes)?;
        if self.waiting.is_empty() && self.admit(bytes) {
            return Ok(true);
        }
        if wait {
            self.waiting.push_back(bytes);
        }
        Ok(false)
    }

    pub fn cancel_waiters(&mut self) {
        self.waiting.clear();
    }

    /// Return the number of host promises to wake in FIFO order.
    fn drain(&mut self) -> usize {
        let mut admitted = 0;
        while let Some(&bytes) = self.waiting.front() {
            if !self.admit(bytes) {
                break;
            }
            self.waiting.pop_front();
            admitted += 1;
        }
        admitted
    }

    pub fn resize(&mut self, previous: f64, next: f64) -> Result<usize, &'static str> {
        let previous = count(previous)?;
        let next = count(next)?;
        if self.active == 0 || previous > self.reserved {
            return Err("Cannot resize an unreserved allocation.");
        }
        self.reserved += next - previous;
        Ok(self.drain())
    }

    pub fn release(&mut self, bytes: f64) -> Result<usize, &'static str> {
        let bytes = count(bytes)?;
        if self.active == 0 || bytes > self.reserved {
            return Err("Released more bytes than were reserved.");
        }
        self.active -= 1;
        self.reserved -= bytes;
        Ok(self.drain())
    }
}

pub const FILE_CHUNK_BYTES: u32 = 4 * 1024 * 1024;

pub fn should_stream(size: f64) -> bool {
    size > f64::from(FILE_CHUNK_BYTES)
}

/// An admitted operation may grow without waiting on its own buffers.
/// Keep its original estimate until the retained inputs exceed it.
pub struct Reservation {
    size: Option<f64>,
    retained: f64,
}

impl Reservation {
    pub fn new(size: f64) -> Self {
        Self {
            size: Some(size),
            retained: 0.0,
        }
    }

    pub fn retain(&mut self, bytes: f64) -> Result<Option<(f64, f64)>, &'static str> {
        let size = self
            .size
            .as_mut()
            .ok_or("Content reservation was released.")?;
        if !(0.0..=crate::MAX_SAFE_INTEGER as f64).contains(&bytes) || bytes.fract() != 0.0 {
            return Err("Invalid retained byte count.");
        }
        self.retained += bytes;
        if self.retained <= *size {
            return Ok(None);
        }
        let previous = std::mem::replace(size, self.retained);
        Ok(Some((previous, self.retained)))
    }

    pub fn release(&mut self) -> Option<f64> {
        self.size.take()
    }
}

/// Recheck admission after every asynchronous release. One eviction may
/// unblock all waiting work, and new cache entries can arrive while waiting.
pub async fn reclaim<E, F: std::future::Future<Output = Result<(), E>>>(
    waiting: impl Fn() -> bool,
    mut take_oldest: impl FnMut() -> Result<Option<F>, E>,
) -> Result<(), E> {
    while waiting() {
        let Some(release) = take_oldest()? else { break };
        release.await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_only_when_a_file_exceeds_one_chunk() {
        let chunk = f64::from(FILE_CHUNK_BYTES);
        assert!(!should_stream(chunk));
        assert!(should_stream(chunk + 1.0));
    }

    #[test]
    fn reservations_grow_only_beyond_the_estimate_and_release_once() {
        let mut held = Reservation::new(10.0);
        assert_eq!(held.retain(7.0), Ok(None));
        assert!(held.retain(f64::NAN).is_err());
        assert!(held.retain(0.5).is_err());
        assert_eq!(held.retain(4.0), Ok(Some((10.0, 11.0))));
        assert_eq!(held.release(), Some(11.0));
        assert_eq!(held.release(), None);
        assert!(held.retain(1.0).is_err());
    }
}

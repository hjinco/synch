//! Per-path retry budgets for unstable reads. A scan is the only way to
//! establish whether a deferred snapshot is now usable.
use alloc::{collections::BTreeMap, string::String, vec::Vec};

const DELAYS_MS: [u32; 4] = [1_000, 3_000, 10_000, 30_000];

#[derive(Default)]
pub struct SnapshotRetries {
    pending: BTreeMap<String, Pending>,
    checking: Option<BTreeMap<String, Pending>>,
}

#[derive(Default)]
struct Pending {
    attempt: usize,
    reason: String,
}

impl SnapshotRetries {
    pub fn pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn checking(&self, path: &str) -> bool {
        self.checking
            .as_ref()
            .is_some_and(|files| files.contains_key(path))
    }

    pub fn running(&self) -> bool {
        self.checking.is_some()
    }

    pub fn can_begin(&self) -> bool {
        self.pending() && self.checking.is_none()
    }

    pub fn begin(&mut self) -> bool {
        if !self.can_begin() {
            return false;
        }
        self.checking = Some(core::mem::take(&mut self.pending));
        true
    }

    pub fn cancel(&mut self) -> bool {
        if let Some(previous) = self.checking.take() {
            self.pending.extend(previous);
            true
        } else {
            false
        }
    }

    pub fn defer(&mut self, path: String, reason: String) {
        self.pending.entry(path).or_default().reason = reason;
    }

    pub fn delay(&self) -> Option<f64> {
        if self.checking.is_some() {
            return None;
        }
        self.pending
            .values()
            .filter_map(|file| DELAYS_MS.get(file.attempt))
            .min()
            .copied()
            .map(f64::from)
    }

    // A completed listing verifies all paths except those deferred again.
    // A failed listing cannot verify an omitted path, even when the host
    // successfully surfaced its error. Count at most one attempt per pass.
    pub fn finish(&mut self, timer: bool, scanned: bool) -> Vec<(String, String)> {
        let previous = self.checking.take().unwrap_or_default();
        let mut exhausted = Vec::new();
        for (path, old) in previous {
            let attempt = old.attempt;
            let file = if scanned {
                let Some(file) = self.pending.get_mut(&path) else {
                    continue;
                };
                file
            } else {
                self.pending.entry(path.clone()).or_insert(old)
            };
            if timer {
                file.attempt = (attempt + 1).min(DELAYS_MS.len());
                if attempt < DELAYS_MS.len() && file.attempt == DELAYS_MS.len() {
                    exhausted.push((path, file.reason.clone()));
                }
            } else if !scanned {
                file.attempt = attempt;
            }
        }
        exhausted
    }
}

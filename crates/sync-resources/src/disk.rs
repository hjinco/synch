//! Logical disk admission, independent of memory grants and disk worker slots.
//! A host supplies volume identities and current free space. This coordinates
//! concurrent transfers in the process, but cannot prevent external writes.
use std::{collections::BTreeMap, sync::Mutex};

#[derive(Clone, Copy)]
pub struct Volume {
    pub id: u64,
    pub available: u64,
}

#[derive(Default)]
struct Ledger {
    generation: u64,
    pending: BTreeMap<u64, u64>,
}

#[derive(Default)]
pub struct Budget(Mutex<Ledger>);

/// Keep this with the files, including while a detached worker owns them.
pub struct Reservation<'a> {
    budget: &'a Budget,
    // Preserve copy order even if two paths share a volume.
    copies: Vec<(u64, u64)>,
}

impl Budget {
    pub const fn new() -> Self {
        Self(Mutex::new(Ledger {
            generation: 0,
            pending: BTreeMap::new(),
        }))
    }

    /// Reserve all copies or none. Probe outside the lock so a slow mount
    /// never blocks cancellation. Retry if a writer changed the accounting
    /// while the host was measuring free space.
    pub fn reserve<E>(
        &self,
        mut probe: impl FnMut() -> Result<Vec<(Volume, u64)>, E>,
    ) -> Result<Option<Reservation<'_>>, E> {
        loop {
            let generation = self.0.lock().unwrap().generation;
            let copies = probe()?;
            let mut ledger = self.0.lock().unwrap();
            if ledger.generation != generation {
                continue;
            }
            let mut pending = ledger.pending.clone();
            for (volume, bytes) in &copies {
                let charge = pending.entry(volume.id).or_default();
                let Some(total) = charge.checked_add(*bytes) else {
                    return Ok(None);
                };
                *charge = total;
            }
            if copies
                .iter()
                .any(|(volume, _)| pending[&volume.id] > volume.available)
            {
                return Ok(None);
            }
            ledger.pending = pending;
            ledger.generation = generation.wrapping_add(1);
            return Ok(Some(Reservation {
                budget: self,
                copies: copies.into_iter().map(|(v, n)| (v.id, n)).collect(),
            }));
        }
    }
}

impl Reservation<'_> {
    pub fn volumes(&self) -> impl Iterator<Item = u64> + '_ {
        self.copies.iter().map(|&(id, _)| id)
    }

    /// A successful write is now reflected in filesystem free space. Keep
    /// the rest of this copy and every other copy reserved.
    pub fn written(&mut self, copy: usize, bytes: u64) {
        if bytes == 0 {
            return;
        }
        let (id, remaining) = &mut self.copies[copy];
        *remaining = remaining
            .checked_sub(bytes)
            .expect("Exceeded disk reservation");
        let mut ledger = self.budget.0.lock().unwrap();
        *ledger.pending.get_mut(id).unwrap() -= bytes;
        ledger.generation = ledger.generation.wrapping_add(1);
    }
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        let mut ledger = self.budget.0.lock().unwrap();
        for &(id, bytes) in &self.copies {
            if bytes != 0 {
                *ledger.pending.get_mut(&id).unwrap() -= bytes;
            }
        }
        ledger.pending.retain(|_, bytes| *bytes != 0);
        ledger.generation = ledger.generation.wrapping_add(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn disk(id: u64, available: u64) -> Volume {
        Volume { id, available }
    }

    fn reserve<'a>(budget: &'a Budget, copies: &[(Volume, u64)]) -> Option<Reservation<'a>> {
        budget.reserve(|| Ok::<_, ()>(copies.to_vec())).unwrap()
    }

    #[test]
    fn combines_mount_aliases_and_releases_all_copies() {
        let budget = Budget::new();
        let a = disk(1, 100);
        let b = disk(2, 60);
        assert!(reserve(&budget, &[(a, 51), (a, 51)]).is_none());
        assert!(reserve(&budget, &[(disk(1, 95), 50), (a, 50)]).is_none());
        let transfer = reserve(&budget, &[(a, 60), (b, 60)]).unwrap();
        assert!(reserve(&budget, &[(a, 1), (b, 1)]).is_none());
        let other = reserve(&budget, &[(a, 40)]).unwrap();
        std::thread::scope(|scope| {
            scope.spawn(move || drop(transfer));
        });
        assert!(reserve(&budget, &[(a, 61)]).is_none());
        drop(other);
        assert!(reserve(&budget, &[(a, 100), (b, 60)]).is_some());
    }

    #[test]
    fn a_concurrent_append_invalidates_the_sample_without_double_charging() {
        let budget = Budget::new();
        let a = disk(1, 200);
        let mut first = reserve(&budget, &[(a, 60), (a, 60)]).unwrap();
        let mut probes = 0;
        let excess = budget
            .reserve(|| {
                probes += 1;
                if probes == 1 {
                    first.written(0, 60);
                    return Ok::<_, ()>(vec![(a, 81)]);
                }
                Ok(vec![(disk(1, 140), 81)])
            })
            .unwrap();
        assert!(excess.is_none());
        assert_eq!(probes, 2);
        let current = disk(1, 140);
        assert!(reserve(&budget, &[(current, 40), (current, 40)]).is_some());
    }

    #[test]
    fn never_wraps_or_leaks_a_partial_reservation() {
        let budget = Budget::new();
        let a = disk(1, u64::MAX);
        assert!(reserve(&budget, &[(a, u64::MAX), (a, 1)]).is_none());
        let _all = reserve(&budget, &[(a, u64::MAX)]).unwrap();
        assert!(reserve(&budget, &[(a, 1)]).is_none());
    }
}

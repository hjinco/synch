//! Each offer is a hypothetical append to the same queue. Rank the
//! prefix once, then test each producer against the same drain barriers.
use super::{Capacity, Class, Descriptor, Kind, Producers, Rank, Selector, Waiting};
use std::cell::OnceCell;

type WaiterFilter<'a, P> = &'a dyn Fn(&Descriptor<P>) -> bool;

#[derive(Clone, Copy)]
struct Prefix {
    best: Option<Rank>,
    available: f64,
    protected_only: bool,
    preserve_pair: bool,
    keep_bulk: bool,
    keep_protected: bool,
    draining: bool,
}

impl Prefix {
    fn new(capacity: Capacity) -> Self {
        Self {
            best: None,
            available: f64::INFINITY,
            protected_only: false,
            preserve_pair: false,
            keep_bulk: false,
            keep_protected: false,
            draining: capacity.exclusive,
        }
    }

    // The front exclusive job on an idle ledger is handled before scanning.
    // All other barriers preserve the queue prefix. Only permit requests for
    // a live operation can pass them, even for zero-byte work.
    fn eligible<P: Class>(
        &mut self,
        selector: &Selector,
        waiter: &Descriptor<P>,
        capacity: Capacity,
        remaining: impl Fn(&Descriptor<P>) -> u64,
    ) -> bool {
        if waiter.policy.exclusive() {
            self.draining = true;
            return false;
        }
        if (self.draining && waiter.kind != Kind::Continuation)
            || (self.protected_only && waiter.needs_bulk_bytes())
            || (waiter.bytes > 0. && waiter.bytes > self.available)
        {
            return false;
        }
        // Saturation is independent of stage permits. An older reader must
        // never block a continuation that can free a payload.
        let preserve = if waiter.policy.bulk() {
            &mut self.keep_bulk
        } else {
            &mut self.keep_protected
        };
        if waiter.kind == Kind::Payload && remaining(waiter) <= u64::from(*preserve) {
            return false;
        }
        let cost = waiter.cost();
        if self.preserve_pair && (cost.cpu != 0 || cost.disk != 0) {
            return false;
        }
        let bytes_fit = waiter.kind == Kind::Continuation
            || (waiter.bytes <= capacity.free
                && (!waiter.policy.bulk() || waiter.bytes <= capacity.bulk_free));
        if bytes_fit && cost.fits(capacity.permits) {
            return true;
        }
        if selector.aged(waiter) {
            // Protect bytes even when only a stage is busy. Otherwise
            // competing jobs can alternate taking the bytes and the permit.
            *preserve |= waiter.kind == Kind::Payload;
            if waiter.bytes > 0. {
                if waiter.policy.bulk() {
                    self.protected_only = true;
                    self.available = self.available.min(capacity.protected_free);
                } else {
                    self.available = self.available.min(capacity.free - waiter.bytes);
                }
            }
            // Once its bytes fit, let both resources drain together.
            self.preserve_pair |= bytes_fit && cost.cpu != 0 && cost.disk != 0;
        }
        false
    }

    // A declined offer never consumes capacity or changes another offer.
    fn prefers<P: Class>(
        mut self,
        selector: &Selector,
        offer: &Descriptor<P>,
        index: usize,
        capacity: Capacity,
        remaining: impl Fn(&Descriptor<P>) -> u64,
    ) -> bool {
        offer.cost().fits(capacity.permits)
            && self
                .best
                .is_none_or(|best| selector.rank(offer, index) < best)
            && self.eligible(selector, offer, capacity, remaining)
    }
}

impl Selector {
    /// Compare multiple producers against one immutable snapshot. A full
    /// permit or payload pool usually disqualifies an offer before the scan.
    pub fn immediate<P: Class, T>(
        &self,
        waiting: &Waiting<P, T>,
        capacity: Capacity,
        remaining: impl Fn(&Descriptor<P>) -> u64,
    ) -> impl Fn(&Descriptor<P>) -> bool {
        let prefix = OnceCell::new();
        move |offer| {
            if offer.policy.exclusive() {
                return waiting.is_empty() && capacity.idle;
            }
            if (capacity.idle && waiting.front().is_some_and(|w| w.policy.exclusive()))
                || !Prefix::new(capacity).eligible(self, offer, capacity, &remaining)
            {
                return false;
            }
            let prefix =
                prefix.get_or_init(|| self.scan(waiting, capacity, &remaining, None, true));
            prefix.prefers(self, offer, waiting.len(), capacity, &remaining)
        }
    }

    /// Before consuming a permit, let a higher-ranked producer blocked by
    /// lookahead claim it. It must be able to start immediately. A waiting
    /// upload cannot hold a permit hostage to bytes it does not have.
    pub fn grant<P: Class, T>(
        &self,
        waiting: &Waiting<P, T>,
        producers: &Producers<P>,
        capacity: Capacity,
        remaining: impl Fn(&Descriptor<P>) -> u64,
        compete: impl Fn(&Descriptor<P>, &Descriptor<P>) -> bool,
    ) -> Option<usize> {
        if !waiting.can_start(capacity.permits, false, false) {
            return None;
        }
        if capacity.idle && waiting.front()?.policy.exclusive() {
            return Some(0);
        }
        let prefix = self.scan(waiting, capacity, &remaining, None, !producers.is_empty());
        let first = prefix.best?.index;
        if producers.is_empty() {
            return Some(first);
        }
        let preferred: Vec<_> = producers
            .offers()
            .filter(|offer| prefix.prefers(self, offer, waiting.len(), capacity, &remaining))
            .collect();
        let independent = |w: &Descriptor<P>| preferred.iter().all(|p| !compete(w, p));
        if independent(waiting.request(first)) {
            return Some(first);
        }
        self.scan(waiting, capacity, remaining, Some(&independent), false)
            .best
            .map(|rank| rank.index)
    }

    fn scan<P: Class, T>(
        &self,
        waiting: &Waiting<P, T>,
        capacity: Capacity,
        remaining: impl Fn(&Descriptor<P>) -> u64,
        allowed: Option<WaiterFilter<'_, P>>,
        has_offers: bool,
    ) -> Prefix {
        let mut prefix = Prefix::new(capacity);
        for index in waiting.indices(allowed.is_some()) {
            let waiter = waiting.request(index);
            if prefix.eligible(self, waiter, capacity, &remaining)
                && allowed.is_none_or(|f| f(waiter))
            {
                let rank = self.rank(waiter, index);
                prefix.best = Some(prefix.best.map_or(rank, |old| rank.min(old)));
            }
            // Even after the last runnable waiter, a barrier in the tail
            // can still exclude an appended offer.
            if !has_offers
                && (prefix.protected_only || prefix.preserve_pair)
                && !waiting.can_start(
                    capacity.permits,
                    prefix.protected_only,
                    prefix.preserve_pair,
                )
            {
                break;
            }
        }
        prefix
    }
}

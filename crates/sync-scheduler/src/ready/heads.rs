//! A long batch can enqueue hundreds of identical permit requests. Keep
//! the first of each kind in queue order. A later zero-byte continuation
//! cannot outrank it or erect a stronger drain barrier. Payloads, arbitrary
//! predicates and non-monotone arrivals always retain full FIFO visibility.
use super::{Class, Descriptor, Kind, Session, Waiter};
use std::collections::VecDeque;

type Lane = (Session, usize, usize, bool);

fn lane(w: &Descriptor<impl Class>) -> Option<Lane> {
    (w.kind == Kind::Continuation && w.bytes == 0. && !w.policy.exclusive())
        .then(|| (w.session, w.priority(), w.resource(), w.policy.bulk()))
}

struct Head {
    index: usize,
    lane: Option<Lane>,
    count: usize,
}

#[derive(Default)]
pub(super) struct Heads {
    rows: Vec<Head>,
    last_arrival: u64,
}

// Bound maintenance cost for very diverse queues. The full scan is always
// correct and avoids allocating an index on small ordinary workloads.
const START: usize = 64;
const MAX_HEADS: usize = 128;

impl Heads {
    pub fn indices(&self, len: usize, filtered: bool) -> impl Iterator<Item = usize> + '_ {
        let indexed = !filtered && self.active();
        let count = if indexed { self.rows.len() } else { len };
        (0..count).map(move |i| if indexed { self.rows[i].index } else { i })
    }

    fn active(&self) -> bool {
        !self.rows.is_empty()
    }

    pub fn pushed<P: Class, T>(&mut self, entries: &VecDeque<Waiter<P, T>>) {
        if self.active() {
            self.insert(entries.len() - 1, &entries.back().unwrap().request);
        } else if entries.len() == START {
            self.rebuild(entries);
        }
    }

    pub fn rebuild<P: Class, T>(&mut self, entries: &VecDeque<Waiter<P, T>>) {
        self.rows.clear();
        self.last_arrival = 0;
        if entries.len() >= START {
            for (index, w) in entries.iter().enumerate() {
                self.insert(index, &w.request);
                if !self.active() {
                    break;
                }
            }
        }
    }

    fn insert(&mut self, index: usize, request: &Descriptor<impl Class>) {
        let lane = lane(request);
        if lane.is_some() {
            if request.arrival < self.last_arrival {
                self.rows.clear();
                return;
            }
            self.last_arrival = request.arrival;
            if let Some(head) = self.rows.iter_mut().find(|h| h.lane == lane) {
                head.count += 1;
                return;
            }
        }
        if self.rows.len() == MAX_HEADS {
            self.rows.clear();
            return;
        }
        self.rows.push(Head {
            index,
            lane,
            count: 1,
        });
    }

    pub fn removed<P: Class, T>(
        &mut self,
        entries: &VecDeque<Waiter<P, T>>,
        index: usize,
        request: &Descriptor<P>,
    ) {
        if !self.active() {
            return;
        }
        let key = lane(request);
        let position = self
            .rows
            .iter()
            .position(|h| {
                if key.is_some() {
                    h.lane == key
                } else {
                    h.index == index
                }
            })
            .expect("removed waiter has a head");
        let mut head = self.rows.remove(position);
        for row in &mut self.rows {
            if row.index > index {
                row.index -= 1;
            }
        }
        head.count -= 1;
        if head.count != 0 {
            if head.index == index {
                head.index = (index..entries.len())
                    .find(|&i| lane(&entries[i].request) == key)
                    .expect("continuation behind the departing head");
            }
            self.rows
                .insert(self.rows.partition_point(|h| h.index < head.index), head);
        }
    }
}

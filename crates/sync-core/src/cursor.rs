//! Advance only across a contiguous, durable prefix. Both protocols share
//! these rules, regardless of page boundaries or worker completion order.
use alloc::{collections::BTreeSet, vec::Vec};

/// Forget acknowledgements as soon as the gap before them closes.
pub struct PushCheckpoint {
    cursor: u64,
    highest: u64,
    ahead: BTreeSet<u64>,
}

impl PushCheckpoint {
    pub fn new(cursor: u64) -> Self {
        Self {
            cursor,
            highest: cursor,
            ahead: BTreeSet::new(),
        }
    }

    pub fn acknowledge(&mut self, seq: u64) {
        if seq <= self.cursor {
            return;
        }
        self.highest = self.highest.max(seq);
        self.ahead.insert(seq);
        while let Some(next) = self.cursor.checked_add(1) {
            if !self.ahead.remove(&next) {
                break;
            }
            self.cursor = next;
        }
    }

    pub fn cursor(&self) -> u64 {
        self.cursor
    }
    pub fn highest(&self) -> u64 {
        self.highest
    }
    pub fn needs_pull(&self) -> bool {
        !self.ahead.is_empty()
    }
}

pub fn pull(
    current: u64,
    highest: Option<u64>,
    first_deferred: Option<u64>,
    target: Option<u64>,
) -> u64 {
    let end = match first_deferred {
        Some(first) => first.saturating_sub(1),
        None => target.or(highest).unwrap_or(current),
    };
    current.max(end)
}

/// A bounded listing can span several partially filled pages. Index every
/// row, even a short tail, before admitting workers. Checkpoint at group
/// boundaries, leaving the last sequence open in case more IDs share it.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PullPrefixes<const GROUP: usize> {
    completed: Vec<bool>,
    boundaries: Vec<u64>,
    next: usize,
}

impl<const GROUP: usize> PullPrefixes<GROUP> {
    pub fn new(sequences: impl IntoIterator<Item = u64>) -> Self {
        let mut prefixes = Self::default();
        prefixes.extend(sequences);
        prefixes
    }

    /// Return the absolute index of the first appended row.
    pub fn extend(&mut self, sequences: impl IntoIterator<Item = u64>) -> usize {
        let start = self.completed.len();
        for seq in sequences {
            self.completed.push(false);
            if self.completed.len().is_multiple_of(GROUP) {
                self.boundaries.push(seq.saturating_sub(1));
            }
        }
        start
    }

    pub fn applied(&mut self, index: usize) -> Option<u64> {
        let done = self.completed.get_mut(index)?;
        if core::mem::replace(done, true) || index != self.next {
            return None;
        }
        let mut prefix = None;
        while self.completed.get(self.next) == Some(&true) {
            self.next += 1;
            if self.next.is_multiple_of(GROUP) {
                prefix = Some(self.boundaries[self.next / GROUP - 1]);
            }
        }
        prefix
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn receipt_gaps_and_duplicates_do_not_skip_the_unobserved_prefix() {
        let mut receipt = PushCheckpoint::new(3);
        for seq in [5, 7, 3, 4, 5, 1] {
            receipt.acknowledge(seq);
        }
        assert_eq!(receipt.cursor(), 5);
        assert!(receipt.needs_pull());
        assert_eq!(receipt.highest(), 7);
        receipt.acknowledge(6);
        assert!(!receipt.needs_pull());
        assert_eq!(receipt.cursor(), 7);
        assert_eq!(pull(7, Some(14), Some(10), Some(18)), 9);
        assert_eq!(pull(7, Some(14), Some(4), Some(18)), 7);
        assert_eq!(pull(7, Some(14), None, Some(18)), 18);
    }

    #[test]
    fn short_pages_and_duplicate_completions_cannot_cover_a_gap() {
        let mut rows = PullPrefixes::<3>::new([1, 2, 3, 4]);
        assert_eq!(rows.applied(6), None);
        for i in [2, 1, 1, 3] {
            assert_eq!(rows.applied(i), None);
        }
        assert_eq!(rows.extend([5, 5, 5, 8, 9]), 4);
        for i in [8, 4, 7, 6, 8] {
            assert_eq!(rows.applied(i), None);
        }
        assert_eq!(rows.applied(0), Some(2));
        assert_eq!(rows.applied(0), None);
        assert_eq!(rows.applied(5), Some(8));
        assert_eq!(rows.applied(5), None);
    }

    #[test]
    fn only_contiguous_groups_advance_before_a_sequence_shared_by_two_groups() {
        // One sequence owns rows on both sides of the second boundary.
        let mut groups =
            PullPrefixes::<100>::new((1..=250).map(|seq| if seq == 201 { 200 } else { seq }));
        for i in (1..250).rev() {
            assert_eq!(groups.applied(i), None);
        }
        assert_eq!(groups.applied(0), Some(199));
    }

    #[test]
    fn an_unfinished_tail_never_publishes_an_incomplete_group() {
        let mut groups = PullPrefixes::<100>::new(1..=150);
        for i in 0..150 {
            assert_eq!(groups.applied(i), (i == 99).then_some(99));
        }
    }
}

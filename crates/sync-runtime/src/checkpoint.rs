use std::collections::HashSet;

/// Forget acknowledgements as soon as the gap before them closes.
pub struct PushCheckpoint {
    cursor: u64,
    highest: u64,
    ahead: HashSet<u64>,
}

impl PushCheckpoint {
    pub fn new(cursor: u64) -> Self {
        Self {
            cursor,
            highest: cursor,
            ahead: HashSet::new(),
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

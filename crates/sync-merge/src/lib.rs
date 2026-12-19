//! Pure three-way merges. Callers choose a strategy and supply verified bytes
//! from the common base and its two descendants.

mod text;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MergeStrategy {
    /// Merge non-overlapping edits to UTF-8 lines, preserving their terminators.
    Text,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MergeFailure {
    /// The inputs are incompatible or edits overlap.
    Conflict,
    /// A clean result could not be determined within the strategy's limits.
    Capacity,
}

impl MergeStrategy {
    /// Return a clean result without writing conflict markers into the file.
    pub fn merge(self, base: &[u8], local: &[u8], remote: &[u8]) -> Result<Vec<u8>, MergeFailure> {
        match self {
            Self::Text => text::merge(base, local, remote),
        }
    }

    /// Strategy-specific scratch space for the combined size of all inputs.
    /// The caller accounts separately for buffers, copies and output.
    pub fn scratch_bytes(self, input_bytes: u64) -> u64 {
        match self {
            Self::Text => text::scratch_bytes(input_bytes),
        }
    }
}

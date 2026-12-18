//! Sync sessions choose how much ciphertext to retain for retries.
pub use sync_content::memory::{
    AdmissionMetrics, ByteBudget, CiphertextCache as RetryCache, ContentReservation, FixedProfile,
    MemoryUsage, ReadWindow, ResourceLimits, budget,
};

pub const RETRY_CACHE_BYTES: u64 = 8 * 1024 * 1024;

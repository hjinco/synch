//! Sync sessions choose how much ciphertext to retain for retries.
pub use sync_resources::memory::{
    AdmissionMetrics, ByteBudget, Charged, CiphertextCache as RetryCache, ContentReservation, Hold,
    MemoryUsage, Priority, Purpose, ReadWindow, ResourceLimits, ResourceProfile, ResourceUsage,
    SchedulingMetrics, SchedulingSnapshot, SchedulingTargets, Stage, StageGrant, StageQueue, Work,
    budget,
};

pub const RETRY_CACHE_BYTES: u64 = 8 * 1024 * 1024;

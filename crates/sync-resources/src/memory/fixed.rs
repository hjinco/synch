//! Opt-in limits for a shared budget. Selecting a profile does not select a
//! file reader or grant any host capability.
use super::budget;
use sync_platform::MAX_SAFE_INTEGER;

const MIB: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FixedProfile {
    ObsidianDesktop,
    ObsidianMobile,
    Cli,
}

/// Upper bounds. Omitting a host or caller cap leaves the profile in charge.
/// Only the result stored on the shared budget is used for admission.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceLimits {
    pub bytes: u64,
    pub protected_bytes: u64,
    pub initial_blocks: u64,
    pub max_blocks: u64,
    pub lookahead: u64,
    pub cpu_jobs: u64,
    pub disk_reads: u64,
    pub http_requests: u64,
}

impl Default for ResourceLimits {
    fn default() -> Self {
        Self {
            bytes: MAX_SAFE_INTEGER,
            protected_bytes: MAX_SAFE_INTEGER,
            initial_blocks: MAX_SAFE_INTEGER,
            max_blocks: MAX_SAFE_INTEGER,
            lookahead: MAX_SAFE_INTEGER,
            cpu_jobs: MAX_SAFE_INTEGER,
            disk_reads: MAX_SAFE_INTEGER,
            http_requests: MAX_SAFE_INTEGER,
        }
    }
}

impl FixedProfile {
    pub(super) fn resolve(
        self,
        total_memory_bytes: Option<f64>,
        host: ResourceLimits,
        overrides: ResourceLimits,
    ) -> Result<ResourceLimits, &'static str> {
        let mobile = self == Self::ObsidianMobile;
        let memory = budget(total_memory_bytes, mobile) as u64;
        let mut limits = ResourceLimits {
            bytes: memory.min(if mobile { 64 * MIB } else { 160 * MIB }),
            protected_bytes: if mobile { 8 * MIB } else { 24 * MIB },
            initial_blocks: if mobile { 1 } else { 2 },
            max_blocks: if mobile { 1 } else { 3 },
            lookahead: if mobile { 2 } else { 8 },
            cpu_jobs: if mobile { 1 } else { 2 },
            disk_reads: if mobile { 1 } else { 2 },
            http_requests: if mobile { 2 } else { 4 },
        };
        for cap in [host, overrides] {
            limits.restrict(cap)?;
        }
        // A tiny budget can be entirely protected. Never raise a ceiling
        // to accommodate a default reservation or a concurrency target.
        limits.protected_bytes = limits.protected_bytes.min(limits.bytes);
        limits.initial_blocks = limits.initial_blocks.min(limits.max_blocks);
        Ok(limits)
    }
}

impl ResourceLimits {
    fn restrict(&mut self, cap: Self) -> Result<(), &'static str> {
        for (limit, value) in [
            (&mut self.bytes, cap.bytes),
            (&mut self.protected_bytes, cap.protected_bytes),
            (&mut self.initial_blocks, cap.initial_blocks),
            (&mut self.max_blocks, cap.max_blocks),
            (&mut self.lookahead, cap.lookahead),
            (&mut self.cpu_jobs, cap.cpu_jobs),
            (&mut self.disk_reads, cap.disk_reads),
            (&mut self.http_requests, cap.http_requests),
        ] {
            if !(1..=MAX_SAFE_INTEGER).contains(&value) {
                return Err("Resource limits must be positive safe integers.");
            }
            *limit = (*limit).min(value);
        }
        Ok(())
    }
}

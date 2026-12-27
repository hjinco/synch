//! Profile limits for a shared budget. Selecting a profile does not select a
//! file reader or grant any host capability.
use super::budget;
use sync_platform::MAX_SAFE_INTEGER;

const MIB: u64 = 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResourceProfile {
    ObsidianDesktop,
    ObsidianMobile,
    Cli,
}

/// Immutable profile ceilings after applying host and caller caps.
/// initial_blocks seeds the block window, max_blocks bounds later targets.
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

impl ResourceProfile {
    /// Prepare at most one socket commit's worth of direct blocks per request.
    pub const MAX_BATCH_ITEMS: usize = 100;

    pub(super) fn max_bytes(self) -> u64 {
        match self {
            Self::ObsidianMobile => super::MOBILE_MAX_BYTES,
            Self::ObsidianDesktop | Self::Cli => super::DESKTOP_MAX_BYTES,
        }
    }

    pub(super) fn initial_http(self, limits: ResourceLimits) -> u64 {
        match self {
            Self::ObsidianMobile => 8,
            Self::ObsidianDesktop if limits.wide_batches() => 24,
            _ => 12,
        }
    }

    pub(super) fn resolve(
        self,
        total_memory_bytes: Option<f64>,
        host: ResourceLimits,
        overrides: ResourceLimits,
    ) -> Result<ResourceLimits, &'static str> {
        let mobile = self == Self::ObsidianMobile;
        let mut limits = ResourceLimits {
            // Production hosts supply a resolved budget. An omitted cap
            // still uses the conservative fallback for unknown RAM.
            bytes: if total_memory_bytes.is_none() && host.bytes != MAX_SAFE_INTEGER {
                self.max_bytes()
            } else {
                budget(total_memory_bytes, mobile) as u64
            },
            protected_bytes: if mobile { 8 * MIB } else { 24 * MIB },
            initial_blocks: if mobile { 2 } else { 4 },
            max_blocks: if mobile { 2 } else { 8 },
            lookahead: if mobile { 6 } else { 24 },
            cpu_jobs: match self {
                Self::Cli => std::thread::available_parallelism().map_or(1, |n| n.get() as u64),
                Self::ObsidianDesktop => 8,
                Self::ObsidianMobile => 4,
            },
            disk_reads: if mobile { 4 } else { 8 },
            http_requests: MAX_SAFE_INTEGER,
        };
        for cap in [host, overrides] {
            limits.restrict(cap)?;
        }
        // A tiny budget can be entirely protected. Never raise a ceiling
        // to accommodate a default reservation or a concurrency target.
        limits.protected_bytes = limits.protected_bytes.min(limits.bytes);
        limits.initial_blocks = limits.initial_blocks.min(limits.max_blocks);
        let window = limits.max_blocks + limits.lookahead;
        limits.http_requests = limits.http_requests.min(window);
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

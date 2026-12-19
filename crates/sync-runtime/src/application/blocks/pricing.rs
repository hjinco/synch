//! Admit one complete upload before taking path locks. The planner, block
//! transfer and final live read run in sequence under the same reservation.
use super::*;
use sync_content::v3::{MAX_BLOCK, OVERHEAD, plan};

pub fn upload_purpose(path: &str) -> Purpose {
    if rules::auto_merge(path) {
        Purpose::Note
    } else {
        Purpose::Other
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct UploadCost {
    pub bytes: u64,
    pub verification_limit: u64,
}

// Old v2 rows can predate size tracking. Reserve the full buffered
// verification window in that case. Snapshot readers stat the live file
// against this allowance before GET, native staged writes hash in windows.
pub(super) fn previous_limit(row: &Row) -> u64 {
    if let Some(info) = &row.v3 {
        return info.length.unwrap_or(u64::MAX);
    }
    row.local_size
        .filter(|&n| crate::is_safe_size(n))
        .map_or(MAX_BLOCK as u64, |n| n as u64)
}

impl<H: Host, T> Blocks<'_, H, T> {
    /// The slot covers block processing and text conversion. The snapshot
    /// and its bridge copy can be as large as either side of a replacement.
    pub(super) fn install_cost(&self, length: u64, previous: Option<&Row>) -> Option<(u64, u64)> {
        let limit = previous.map_or(0, previous_limit).max(length);
        let bytes = match self.host.reader() {
            Some(manifest::Reader::Snapshot { limit: max }) => {
                if limit > max.min(MAX_BLOCK as u64) {
                    return None;
                }
                SLOT + 2 * limit
            }
            _ => SLOT,
        };
        self.host
            .budget()
            .fits_bulk(bytes)
            .then_some((bytes, limit))
    }

    pub(super) fn upload_cost(&self, path: &str, length: u64) -> Option<UploadCost> {
        let budget = self.host.budget();
        let reader = self.host.reader()?;
        let fixed = budget.fixed_limits().is_some();
        let bytes = reader.reservation(length, fixed)?;
        budget
            .fits_for(bytes, upload_purpose(path))
            .then(|| UploadCost {
                bytes,
                verification_limit: reader.verification_limit(length, fixed),
            })
    }
}

impl manifest::Reader {
    // Keep small saves within this grant and the adapter's read limit.
    // Larger changes are left for the next scan without waiting under a lock.
    fn verification_limit(self, length: u64, fixed: bool) -> u64 {
        let requested = length.max(if fixed { 4096 } else { MAX_BLOCK as u64 });
        match self {
            Self::Snapshot { limit } => requested.min(limit),
            Self::Sequential | Self::Ranges => requested,
        }
    }

    pub(super) fn reservation(self, length: u64, fixed: bool) -> Option<u64> {
        let snapshot = match self {
            Self::Snapshot { limit } => {
                if length > limit {
                    return None;
                }
                u32::try_from(length).ok()?;
                // The host buffer and a full bridge copy can coexist.
                2 * length
            }
            Self::Sequential | Self::Ranges => 0,
        };
        if !fixed {
            return Some(SLOT + snapshot);
        }

        // Keep the full slot's allowance for prior manifests, bounded
        // indexes and crypto scratch, even when a large file became tiny.
        // Allow four framed copies for plaintext, sealing and transport.
        const SCRATCH: u64 = SLOT - 4 * (MAX_BLOCK + OVERHEAD) as u64;
        let block = length.min(MAX_BLOCK as u64);
        let transfer = 4 * (block + OVERHEAD as u64);
        let partition = plan::partition_window(length) as u64;
        let (planning, verification) = match self {
            Self::Snapshot { .. } => (partition, 2 * self.verification_limit(length, fixed)),
            Self::Sequential | Self::Ranges => {
                (partition + plan::read_window(length) as u64, block)
            }
        };
        Some(SCRATCH + (snapshot + planning.max(transfer)).max(verification))
    }
}

/// Use the same preflight for Wasm discovery and the queued upload.
pub fn snapshot_fits<B: Bytes + Clone, E>(
    budget: &ByteBudget<B, E>,
    purpose: Purpose,
    length: u64,
) -> bool {
    manifest::Reader::Snapshot {
        limit: u32::MAX as u64,
    }
    .reservation(length, budget.fixed_limits().is_some())
    .is_some_and(|bytes| budget.fits_for(bytes, purpose))
}

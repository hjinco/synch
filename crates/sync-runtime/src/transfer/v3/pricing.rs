//! Price the peak of a complete attempt before taking path locks.
use super::*;
use sync_content::v3::{MAX_BLOCK, OVERHEAD, plan};

pub fn upload_purpose(path: &str) -> Purpose {
    if rules::is_markdown(path) {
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

// Leave the existing allowance for crypto, indexes and worker scratch.
const SCRATCH: u64 = SLOT - 4 * (MAX_BLOCK + OVERHEAD) as u64;

/// A successor shares the parent's snapshot and partition index. Reserve
/// its own scratch, buffers and bridge copies, including the upload body.
pub(super) fn block_cost(length: u32) -> u64 {
    SCRATCH + 4 * (u64::from(length) + OVERHEAD as u64)
}

// A direct file without reusable blocks needs no index or planning database.
// Keep room for digest scratch, framing, metadata and the worker handoff
// in addition to all variable-size copies in the ordinary calculation.
const DIRECT_SCRATCH: u64 = 256 * 1024;
// This only sizes local preparation. The wire also checks ciphertext
// overhead and the negotiated item and frame limits before dispatch.
pub(super) const BATCH_BYTES: u64 =
    sync_protocol::realtime::BlockBatch::MAX_ITEM_CIPHER_BYTES as u64;

/// The memory grant may cover multiple copies, but verification must
/// still stop at the length used to price the move.
#[derive(Clone, Copy)]
pub(super) struct MoveCost {
    pub bytes: u64,
    pub verification_limit: u64,
}

pub(super) struct DownloadCost {
    pub bytes: u64,
    pub purpose: Purpose,
    pub verification_limit: u64,
    pub snapshot: bool,
}

pub(super) fn previous_length(row: &Row) -> Option<u64> {
    if let Some(info) = &row.v3 {
        return Some(info.length.unwrap_or(u64::MAX));
    }
    row.local_size
        .filter(|&n| sync_platform::is_safe_size(n))
        .map(|n| n as u64)
}

impl Target {
    /// All lengths are checked against the 32-bit snapshot adapter before
    /// multiplication. Each phase releases its temporary copies before the next.
    pub(super) fn buffered_peak(&self, previous: Option<u64>) -> Option<u64> {
        self.buffered_bytes(previous, SCRATCH)
    }

    fn buffered_bytes(&self, previous: Option<u64>, scratch: u64) -> Option<u64> {
        let length = self.length();
        u32::try_from(length.max(previous.unwrap_or(0))).ok()?;
        let transfer = match self.payload {
            // Response, WebCrypto input and authenticated output.
            Payload::Whole(object) => 2 * object.stored() + length,
            // Four framed copies cover transport and decryption. Only a
            // manifest needs the assembled output alongside the block.
            Payload::Direct(_) => 4 * (length + OVERHEAD as u64),
            Payload::Manifest(_) => length + 4 * (length.min(MAX_BLOCK as u64) + OVERHEAD as u64),
        };
        let publish = match previous {
            // Output plus a full read of the private copy.
            None => 2 * length,
            // Two byte buffers, decoded replacement and expected text,
            // and the current text supplied by the conditional writer.
            Some(old) => 3 * length + 5 * old,
        };
        let verify = 2 * length.max(previous.unwrap_or(0));
        Some(scratch + transfer.max(publish).max(verify))
    }
}

impl<H: Host, T> Blocks<'_, H, T> {
    pub(super) async fn install_cost(
        &self,
        target: &Target,
        observed: Option<&StateRow>,
    ) -> Result<Option<DownloadCost>, H::Error> {
        let path = &target.path;
        let length = target.length();
        if observed.is_some_and(|state| state.dirty.is_some()) {
            // An authenticated echo can only acknowledge the existing upload.
            let cost = self.verification_cost(path, length);
            return Ok(Some(DownloadCost {
                bytes: cost.map_or(SLOT, |c| c.bytes),
                purpose: cost.map_or(Purpose::Other, |_| upload_purpose(path)),
                verification_limit: cost.map_or(0, |c| c.verification_limit),
                snapshot: cost.is_some()
                    && matches!(self.host.reader(), Some(manifest::Reader::Snapshot { .. })),
            }));
        }
        let direct = self.host.stages().is_some()
            && matches!(target.payload, Payload::Direct(_))
            && length <= sync_content::v3::MIN_BLOCK as u64;
        let new_direct = direct
            && observed.is_none_or(|state| state.base.revision == 0 && state.local.is_none());
        let previous = if let Some(row) = observed.and_then(installed_file) {
            // A pre-upgrade row can lack a length. Both snapshot admission and
            // native selection of direct versus staged writes need its real size.
            match previous_length(row) {
                Some(n) => Some(n),
                None => {
                    let Some(size) = self.host.verification_size(path).await? else {
                        return Ok(None);
                    };
                    Some(size)
                }
            }
        } else {
            None
        };
        // A clean, in-place update uses the same single block as a create.
        // Account for the original and the conditional writer as well. A
        // private stage can hold a file descriptor, so only widen buffered
        // replacements and text updates that need no private stage.
        let compact = direct
            && self.batches.is_some()
            && length <= BATCH_BYTES
            && (new_direct
                || previous.is_some_and(|old| {
                    old <= BATCH_BYTES
                        && (matches!(self.host.reader(), Some(manifest::Reader::Snapshot { .. }))
                            || manifest::Writes::direct_text(path, old, self.host.reader()))
                        && observed.is_some_and(|s| target.clean_update(s, self.version))
                }));
        let purpose = if (new_direct || compact) && rules::is_markdown(path) {
            Purpose::Note
        } else {
            Purpose::Other
        };
        Ok(self.priced_download(target, previous, purpose, compact))
    }

    pub(super) fn download_cost(
        &self,
        target: &Target,
        previous: Option<u64>,
        purpose: Purpose,
    ) -> Option<DownloadCost> {
        self.priced_download(target, previous, purpose, false)
    }

    fn priced_download(
        &self,
        target: &Target,
        previous: Option<u64>,
        purpose: Purpose,
        compact: bool,
    ) -> Option<DownloadCost> {
        let budget = self.host.budget();
        let verification_limit = previous.unwrap_or_else(|| target.length());
        let scratch = if (compact || previous.is_none() && matches!(purpose, Purpose::Note))
            && matches!(target.payload, Payload::Direct(_))
        {
            DIRECT_SCRATCH
        } else {
            SCRATCH
        };
        let (bytes, snapshot) =
            if let Some(reader @ manifest::Reader::Snapshot { .. }) = self.host.reader() {
                if !reader.verifies(target.length().max(verification_limit)) {
                    return None;
                }
                let bytes = target.buffered_bytes(previous, scratch)?;
                budget
                    .fits_whole_file(bytes, purpose)
                    .then_some((bytes, true))?
            } else {
                // Native staging streams. A protected direct note still needs a
                // smaller grant to run alongside a large transfer.
                let bytes = if compact || matches!(purpose, Purpose::Note) {
                    target.buffered_bytes(previous, scratch)?
                } else {
                    SLOT
                };
                budget.fits_for(bytes, purpose).then_some((bytes, false))?
            };
        Some(DownloadCost {
            bytes,
            purpose,
            verification_limit,
            snapshot,
        })
    }

    /// Only one local digest is live while a verified replacement is staged.
    pub(super) fn replacement_cost(&self, target: &Target, local: u64) -> Option<DownloadCost> {
        if let Payload::Whole(object) = target.payload
            && !self.host.can_read_whole(object)
        {
            return None;
        }
        let mut cost = self.download_cost(target, None, Purpose::Other)?;
        let movement = self.move_cost(local)?;
        if cost.snapshot {
            cost.bytes = cost.bytes.max(SCRATCH + target.length() + movement.bytes);
            if !self.host.budget().fits_whole_file(cost.bytes, cost.purpose) {
                return None;
            }
        }
        Some(cost)
    }

    /// A move must match the installed length, including on replay.
    /// Each digest releases its buffers before the next read.
    pub(super) fn move_cost(&self, length: u64) -> Option<MoveCost> {
        let reader = self.host.reader()?;
        if !reader.verifies(length) {
            return None;
        }
        let budget = self.host.budget();
        let bytes = match reader {
            manifest::Reader::Snapshot { .. } => {
                let bytes = 2 * length;
                budget
                    .fits_whole_file(bytes, Purpose::Other)
                    .then_some(bytes)
            }
            _ => budget.fits_bulk(SLOT).then_some(SLOT),
        }?;
        Some(MoveCost {
            bytes,
            verification_limit: length,
        })
    }

    /// Receipts also allow a small edit while the commit was in flight.
    pub(super) fn verification_cost(&self, path: &str, length: u64) -> Option<UploadCost> {
        let reader = self.host.reader()?;
        let budget = self.host.budget();
        if !reader.verifies(length) {
            return None;
        }
        let verification_limit =
            reader.verification_limit(length, budget.resource_limits().is_some());
        if !matches!(reader, manifest::Reader::Snapshot { .. }) {
            return self.upload_cost(path, length);
        }
        let bytes = 2 * verification_limit;
        budget
            .fits_whole_file(bytes, upload_purpose(path))
            .then_some(UploadCost {
                bytes,
                verification_limit,
            })
    }

    pub(super) fn upload_cost(&self, path: &str, length: u64) -> Option<UploadCost> {
        self.attempt_cost(path, length, false)
    }

    pub(super) fn attempt_cost(&self, path: &str, length: u64, direct: bool) -> Option<UploadCost> {
        let budget = self.host.budget();
        let reader = self.host.reader()?;
        let scheduled = budget.resource_limits().is_some();
        let purpose = upload_purpose(path);
        let compact = self.batches.is_some() && length <= BATCH_BYTES;
        let bytes = if direct && scheduled && (compact || matches!(purpose, Purpose::Note)) {
            reader.reservation_with(length, scheduled, DIRECT_SCRATCH)?
        } else {
            reader.reservation(length, scheduled)?
        };
        let fits = match reader {
            manifest::Reader::Snapshot { .. } => budget.fits_whole_file(bytes, purpose),
            _ => budget.fits_for(bytes, purpose),
        };
        fits.then(|| UploadCost {
            bytes,
            verification_limit: reader.verification_limit(length, scheduled),
        })
    }
}

impl manifest::Reader {
    // Keep small saves within this grant and the adapter's read limit.
    // Larger changes are left for the next scan without waiting under a lock.
    fn verification_limit(self, length: u64, scheduled: bool) -> u64 {
        let requested = length.max(if scheduled { 4096 } else { MAX_BLOCK as u64 });
        match self {
            Self::Snapshot { limit } => requested.min(limit),
            Self::Sequential | Self::Ranges => requested,
        }
    }

    pub(super) fn reservation(self, length: u64, scheduled: bool) -> Option<u64> {
        self.reservation_with(length, scheduled, SCRATCH)
    }

    fn reservation_with(self, length: u64, scheduled: bool, scratch: u64) -> Option<u64> {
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
        if !scheduled {
            return Some(SLOT + snapshot);
        }

        // Allow four framed copies for plaintext, sealing and transport.
        let block = length.min(MAX_BLOCK as u64);
        let transfer = 4 * (block + OVERHEAD as u64);
        let partition = plan::partition_window(length) as u64;
        let (planning, verification) = match self {
            Self::Snapshot { .. } => (partition, 2 * self.verification_limit(length, scheduled)),
            Self::Sequential | Self::Ranges => {
                (partition + plan::read_window(length) as u64, block)
            }
        };
        Some(scratch + (snapshot + planning.max(transfer)).max(verification))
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
    .reservation(length, budget.resource_limits().is_some())
    .is_some_and(|bytes| budget.fits_whole_file(bytes, purpose))
}

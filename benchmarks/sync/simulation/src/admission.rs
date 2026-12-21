//! Each restart has a fresh resource ledger. Check both of them, then combine
//! counts and durations while keeping the high-water mark of each resource.
use crate::{Device, Result};
use sync_runtime::memory::AdmissionMetrics;

pub fn checked(device: &Device) -> Result<AdmissionMetrics> {
    let metrics = device.budget.metrics().ok_or("Missing admission metrics")?;
    let limit = device
        .budget
        .resource_limits()
        .ok_or("Missing resource limits")?;
    let usage = device.budget.usage();
    if usage.pending != 0
        || usage.reserved > 0.
        || usage.retained > 0.
        || metrics.peak_charged > limit.bytes as f64 + metrics.peak_exclusive_overage
        || metrics.scheduling.is_some_and(|s| {
            s.peak_http_requests > limit.http_requests
                || s.peak_disk_reads > limit.disk_reads
                || s.peak_cpu_jobs > limit.cpu_jobs
        })
    {
        return Err("Admission leak or unaccounted resource overage".into());
    }
    Ok(metrics)
}

pub fn merge(a: &mut AdmissionMetrics, b: AdmissionMetrics) {
    a.peak_charged = a.peak_charged.max(b.peak_charged);
    a.peak_retained = a.peak_retained.max(b.peak_retained);
    a.peak_pending = a.peak_pending.max(b.peak_pending);
    a.peak_exclusive_overage = a.peak_exclusive_overage.max(b.peak_exclusive_overage);
    a.peak_legacy_overage = a.peak_legacy_overage.max(b.peak_legacy_overage);
    a.grants += b.grants;
    a.waits += b.waits;
    a.cancellations += b.cancellations;
    a.evictions += b.evictions;
    if let Some(y) = b.scheduling {
        let x = a.scheduling.get_or_insert_default();
        x.peak_cpu_jobs = x.peak_cpu_jobs.max(y.peak_cpu_jobs);
        x.peak_disk_reads = x.peak_disk_reads.max(y.peak_disk_reads);
        x.peak_http_requests = x.peak_http_requests.max(y.peak_http_requests);
        x.peak_bulk_http_requests = x.peak_bulk_http_requests.max(y.peak_bulk_http_requests);
        x.peak_bulk_payloads = x.peak_bulk_payloads.max(y.peak_bulk_payloads);
        x.peak_protected_payloads = x.peak_protected_payloads.max(y.peak_protected_payloads);
        x.peak_waiting_payloads = x.peak_waiting_payloads.max(y.peak_waiting_payloads);
        x.target_changes += y.target_changes;
    }
    if let Some(y) = b.stage_timings {
        let x = a.stage_timings.get_or_insert_default();
        for (stage, next) in [
            (&mut x.cpu, y.cpu),
            (&mut x.disk, y.disk),
            (&mut x.read_and_hash, y.read_and_hash),
            (&mut x.http, y.http),
        ] {
            stage.calls += next.calls;
            stage.wait_ms += next.wait_ms;
            stage.service_ms += next.service_ms;
        }
    }
    if let Some(y) = b.local {
        let x = a.local.get_or_insert_default();
        x.scan_files += y.scan_files;
        x.scan_bytes += y.scan_bytes;
        x.scan_read_ms += y.scan_read_ms;
        x.scan_digest_ms += y.scan_digest_ms;
        x.cpu_changes += y.cpu_changes;
        x.disk_changes += y.disk_changes;
    }
    if let Some(y) = b.planning {
        let x = a.planning.get_or_insert_default();
        x.calls += y.calls;
        x.bytes += y.bytes;
        x.discarded_bytes += y.discarded_bytes;
        x.peak_read_bytes = x.peak_read_bytes.max(y.peak_read_bytes);
        x.window_changes += y.window_changes;
    }
}

use super::Record;
use std::{cell::Cell, rc::Rc};

// This queue outlives individual transfers. Bound its metadata separately
// so a full queue never holds the bytes needed to upload and drain it.
pub(super) struct EditBudget {
    used: Rc<Cell<u64>>,
    pub(super) limit: u64,
}

impl Default for EditBudget {
    fn default() -> Self {
        Self {
            used: Rc::default(),
            limit: 8 << 20,
        }
    }
}

// The store preserves unknown fields, including extensions on an in-flight
// request. Count their heap allocations without serializing another copy.
fn extension_bytes(value: &serde_json::Value) -> u64 {
    use serde_json::Value;
    match value {
        Value::String(s) => s.capacity() as u64,
        Value::Array(values) => {
            values.capacity() as u64 * size_of::<Value>() as u64
                + values.iter().map(extension_bytes).sum::<u64>()
        }
        Value::Object(fields) => fields
            .iter()
            .map(|(key, v)| 128 + key.capacity() as u64 + extension_bytes(v))
            .sum(),
        _ => 0,
    }
}

// Allow for the three hash tables, fixed fields and revision boxes.
// Count variable fields conservatively, including duplicated keys.
fn estimate(r: &Record) -> u64 {
    let strings = [
        &r.remote_path,
        &r.remote_blob_id,
        &r.remote_hash,
        &r.remote_path_key,
        &r.base_path,
        &r.base_blob_id,
        &r.base_hash,
        &r.local_path,
        &r.local_blob_id,
        &r.local_hash,
        &r.local_path_key,
        &r.pending_mutation_id,
        &r.pending_blocked_reason,
        &r.pending_blob_id,
        &r.pending_hash,
        &r.pending_encrypted_metadata,
    ];
    let mut bytes = 2048
        + 6 * r.entry_id.capacity() as u64
        + strings
            .into_iter()
            .flatten()
            .map(|s| s.capacity() as u64)
            .sum::<u64>();
    for (key, value) in &r.extra {
        bytes += 128 + key.capacity() as u64 + extension_bytes(value);
    }
    bytes
}

impl EditBudget {
    pub(super) fn reserve(
        &self,
        row: &Record,
        saved: Option<&Record>,
        submitted_v2: bool,
    ) -> Option<Charge> {
        let bytes = estimate(row) + saved.map_or(0, estimate);
        let next = self.used.get() + bytes;
        // Leave headroom for saves over a submitted v2 request even
        // during a large scan. Those saves cannot safely spill to disk.
        let limit = if submitted_v2 {
            self.limit
        } else {
            self.limit - self.limit / 8
        };
        if next > limit {
            return None;
        }
        self.used.set(next);
        Some(Charge {
            used: self.used.clone(),
            bytes,
        })
    }
}

// Include staged edits in the limit, even while waiting for a host
// transaction. Aborted transactions and superseded edits release their own charge.
pub(super) struct Charge {
    used: Rc<Cell<u64>>,
    bytes: u64,
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.used.set(self.used.get() - self.bytes);
    }
}

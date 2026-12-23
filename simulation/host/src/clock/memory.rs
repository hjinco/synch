//! Simulated host buffers are accounted separately from the engine's
//! ByteBudget. Pressure never allocates real padding or changes admission.
use super::Clock;
use crate::{Error, Result};
use std::{cell::Cell, rc::Rc};

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryModel {
    pub capacity_bytes: u64,
    #[serde(default)]
    pub pressure_bytes: u64,
    pub fail_at: Option<u64>,
}

impl MemoryModel {
    pub(super) fn valid(self) -> bool {
        self.capacity_bytes > 0
            && self.pressure_bytes <= self.capacity_bytes
            && self.fail_at != Some(0)
    }
}

#[derive(Clone, Copy, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStats {
    pub model_allocations: u64,
    pub model_allocation_failures: u64,
    pub model_allocated_bytes: u64,
    pub model_released_bytes: u64,
    pub peak_model_bytes: u64,
}

pub(super) struct Memory {
    model: MemoryModel,
    stats: Cell<MemoryStats>,
}

pub(crate) struct Buffer(Rc<Memory>, u64);

impl Drop for Buffer {
    fn drop(&mut self) {
        self.0.stats.update(|mut stats| {
            stats.model_released_bytes += self.1;
            stats
        });
    }
}

impl Memory {
    pub(super) fn new(model: MemoryModel) -> Self {
        Self {
            model,
            stats: Cell::new(MemoryStats {
                peak_model_bytes: model.pressure_bytes,
                ..Default::default()
            }),
        }
    }

    fn allocate(self: &Rc<Self>, bytes: u64) -> Result<Buffer> {
        let mut stats = self.stats.get();
        stats.model_allocations += 1;
        let current =
            self.model.pressure_bytes + (stats.model_allocated_bytes - stats.model_released_bytes);
        if self.model.fail_at == Some(stats.model_allocations)
            || bytes > self.model.capacity_bytes - current
        {
            stats.model_allocation_failures += 1;
            self.stats.set(stats);
            return Err(Error::Allocation);
        }
        stats.model_allocated_bytes += bytes;
        stats.peak_model_bytes = stats.peak_model_bytes.max(current + bytes);
        self.stats.set(stats);
        Ok(Buffer(self.clone(), bytes))
    }

    pub(super) fn idle(&self) -> bool {
        let stats = self.stats.get();
        stats.model_allocated_bytes == stats.model_released_bytes
    }
}

impl Clock {
    pub(crate) fn buffer(&self, bytes: usize) -> Result<Option<Buffer>> {
        if bytes == 0 {
            return Ok(None);
        }
        self.0
            .borrow()
            .memory
            .as_ref()
            .map(|m| m.allocate(bytes as u64))
            .transpose()
    }

    pub fn memory_stats(&self) -> Option<MemoryStats> {
        self.0.borrow().memory.as_ref().map(|m| m.stats.get())
    }
}

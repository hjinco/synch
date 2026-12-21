#[cfg(feature = "test-support")]
use crate::operations::SyncRuntime;
use crate::{crypto::JsBytes, local::encode};
use sync_resources::memory;
#[cfg(feature = "test-support")]
use sync_resources::memory::{FixedProfile, ResourceLimits};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = memoryBudget)]
pub fn memory_budget(total: Option<f64>, mobile: bool) -> f64 {
    memory::budget(total, mobile)
}

pub(crate) type ByteBudget = memory::ByteBudget<JsBytes, JsValue>;
pub(crate) type ContentReservation = memory::ContentReservation<JsBytes, JsValue>;
pub(crate) type RetryCache = memory::CiphertextCache<JsBytes, JsValue>;

#[cfg(feature = "test-support")]
#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name = enableAdmissionMetrics)]
    pub fn enable_admission_metrics(&self) -> Result<(), JsValue> {
        self.run()?.live.budget.enable_metrics();
        Ok(())
    }

    #[wasm_bindgen(
        js_name = admissionMetrics,
        unchecked_return_type = "import('../engine').AdmissionMetrics | undefined"
    )]
    pub fn admission_metrics(&self) -> Result<JsValue, JsValue> {
        match self.run()?.live.budget.metrics() {
            Some(metrics) => encode(&metrics),
            None => Ok(JsValue::UNDEFINED),
        }
    }
}

#[wasm_bindgen]
pub struct SharedBudget {
    #[cfg(feature = "test-support")]
    limit: Option<f64>,
    budget: ByteBudget,
}

fn invalid(message: &str) -> JsValue {
    js_sys::TypeError::new(message).into()
}

#[cfg(feature = "test-support")]
fn limits(value: JsValue) -> Result<ResourceLimits, JsValue> {
    if !value.is_object() || js_sys::Array::is_array(&value) {
        return Err(invalid("Expected a resource limits object."));
    }
    // JSON.stringify omits prototype getters, which can silently discard a
    // lower host cap. Read each supported property once, including accessors.
    let mut caps = ResourceLimits::default();
    let fields = [
        ("bytes", &mut caps.bytes),
        ("protectedBytes", &mut caps.protected_bytes),
        ("initialBlocks", &mut caps.initial_blocks),
        ("maxBlocks", &mut caps.max_blocks),
        ("lookahead", &mut caps.lookahead),
        ("cpuJobs", &mut caps.cpu_jobs),
        ("diskReads", &mut caps.disk_reads),
        ("httpRequests", &mut caps.http_requests),
    ];
    for key in js_sys::Reflect::own_keys(&value)? {
        if !fields.iter().any(|(name, _)| key == *name) {
            return Err(invalid("Unknown resource limit."));
        }
    }
    for (name, cap) in fields {
        let raw = js_sys::Reflect::get(&value, &name.into())?;
        if !raw.is_undefined() {
            *cap = raw
                .as_f64()
                .filter(|v| v.fract() == 0. && *v > 0.)
                .ok_or_else(|| invalid("Resource limits must be positive integers."))?
                as u64;
        }
    }
    Ok(caps)
}

/// Only the test host opts into these ceilings. Both plugin hosts use snapshots.
#[cfg(feature = "test-support")]
#[wasm_bindgen(js_name = createFixedBudget)]
pub fn create_fixed_budget(
    mobile: bool,
    total: Option<f64>,
    #[wasm_bindgen(unchecked_param_type = "Partial<import('../content/runtime').ResourceLimits>")]
    host: JsValue,
    #[wasm_bindgen(unchecked_param_type = "Partial<import('../content/runtime').ResourceLimits>")]
    overrides: JsValue,
) -> Result<SharedBudget, JsValue> {
    scheduled(mobile, total, host, overrides, false)
}

/// Only the test host opts into these ceilings. Both plugin hosts use snapshots.
#[cfg(feature = "test-support")]
#[wasm_bindgen(js_name = createAdaptiveBudget)]
pub fn create_adaptive_budget(
    mobile: bool,
    total: Option<f64>,
    #[wasm_bindgen(unchecked_param_type = "Partial<import('../content/runtime').ResourceLimits>")]
    host: JsValue,
    #[wasm_bindgen(unchecked_param_type = "Partial<import('../content/runtime').ResourceLimits>")]
    overrides: JsValue,
) -> Result<SharedBudget, JsValue> {
    scheduled(mobile, total, host, overrides, true)
}

#[cfg(feature = "test-support")]
fn scheduled(
    mobile: bool,
    total: Option<f64>,
    host: JsValue,
    overrides: JsValue,
    adaptive: bool,
) -> Result<SharedBudget, JsValue> {
    let profile = if mobile {
        FixedProfile::ObsidianMobile
    } else {
        FixedProfile::ObsidianDesktop
    };
    let create = if adaptive {
        ByteBudget::adaptive
    } else {
        ByteBudget::fixed
    };
    let budget = create(profile, total, limits(host)?, limits(overrides)?, invalid)?;
    Ok(SharedBudget {
        limit: None,
        budget,
    })
}

#[wasm_bindgen]
impl SharedBudget {
    #[wasm_bindgen(constructor)]
    pub fn new(limit: Option<f64>) -> Result<Self, JsValue> {
        let budget = ByteBudget::new(limit, invalid)?;
        Ok(Self {
            #[cfg(feature = "test-support")]
            limit,
            budget,
        })
    }

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(js_name = tuneLocal)]
    pub fn tune_local(&self, cpu: bool, disk: bool) -> Result<(), JsValue> {
        self.budget.set_local_tuning(memory::LocalTuning {
            cpu,
            disk,
            read_ahead: false,
        })
    }

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(getter)]
    pub fn limit(&self) -> Option<f64> {
        self.budget
            .fixed_limits()
            .map(|limits| limits.bytes as f64)
            .or(self.limit)
    }

    #[wasm_bindgen(
        getter, js_name = fixedLimits,
        unchecked_return_type = "import('../content/runtime').ResourceLimits | undefined"
    )]
    pub fn fixed_limits(&self) -> Result<JsValue, JsValue> {
        match self.budget.fixed_limits() {
            Some(limits) => encode(&limits),
            None => Ok(JsValue::UNDEFINED),
        }
    }

    pub fn dispose(&self, reason: Option<js_sys::Error>) {
        self.budget.cancel(
            reason
                .unwrap_or_else(|| js_sys::Error::new("Bytes-in-flight budget was disposed."))
                .into(),
        );
    }
}

impl SharedBudget {
    pub(crate) fn budget(&self) -> ByteBudget {
        self.budget.clone()
    }
}

#[cfg(synch_fixed_e2e)]
#[wasm_bindgen]
impl SharedBudget {
    #[wasm_bindgen(js_name = fixedGrace)]
    pub fn fixed_grace(&self, enabled: bool) {
        sync_runtime::realtime::fixed_grace(enabled);
    }

    #[wasm_bindgen(js_name = isIdle)]
    pub fn is_idle(&self) -> bool {
        self.budget.is_idle()
    }
}

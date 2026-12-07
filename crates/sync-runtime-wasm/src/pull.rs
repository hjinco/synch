use sync_runtime::pull::{self, Destination, Inspection, Manifest};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct PullManifest(Manifest);

#[wasm_bindgen]
impl PullManifest {
    #[wasm_bindgen(constructor)]
    pub fn new(items: &str) -> Result<Self, JsError> {
        Ok(Self(Manifest::new(serde_json::from_str(items)?)))
    }

    pub fn lookups(&self) -> Vec<usize> {
        self.0.lookups()
    }

    pub fn inspect(&mut self, index: usize, revision: Option<u64>) -> Result<String, JsError> {
        Ok(
            match self.0.inspect(index, revision).map_err(JsError::new)? {
                Inspection::Ignore => "ignore",
                Inspection::Rollback => "rollback",
                Inspection::Skip => "skip",
                Inspection::Supersede => "supersede",
                Inspection::CheckMerge => "check-merge",
                Inspection::Inspect => "inspect",
                Inspection::NoTarget => "no-target",
            }
            .into(),
        )
    }

    pub fn plan(&mut self, targets: &str, final_window: bool) -> Result<(), JsError> {
        self.0
            .plan(serde_json::from_str(targets)?, final_window)
            .map_err(JsError::new)
    }

    pub fn destination(&self, position: usize, reserved: bool) -> Result<String, JsError> {
        Ok(match self
            .0
            .destination(position, reserved)
            .map_err(JsError::new)?
        {
            Destination::Defer => "defer",
            Destination::Rollback => "rollback",
            Destination::Delete => "delete",
            Destination::Apply => "apply",
            Destination::Supersede => "supersede",
            Destination::Conflict => "conflict",
        }
        .into())
    }
}

#[wasm_bindgen(js_name = groupPullApplications)]
pub fn group_pull_applications(input: &str) -> Result<String, JsError> {
    super::plan(input, |window| pull::group_applications(&window))
}

#[wasm_bindgen(js_name = pendingAttempts)]
pub fn pending_attempts(input: &str) -> Result<String, JsError> {
    super::plan(input, sync_runtime::conflict::pending_attempts)
}

#[wasm_bindgen(js_name = preserveConflictCopy)]
pub fn preserve_conflict_copy(upsert: bool, policy: &str) -> bool {
    sync_runtime::rules::conflict_policy(policy).preserve_copy(upsert)
}

#[wasm_bindgen(js_name = mergePendingBytes)]
pub fn merge_pending_bytes(base: &[u8], local: &[u8], remote: &[u8]) -> Option<Vec<u8>> {
    sync_runtime::conflict::merge_bytes(base, local, remote)
}

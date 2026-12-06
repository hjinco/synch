use sync_runtime::recovery::{Recovery, Snapshot};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct RecoveryRun(Recovery);

#[wasm_bindgen]
impl RecoveryRun {
    #[wasm_bindgen(constructor)]
    pub fn new(snapshot: &str) -> Result<Self, JsError> {
        Ok(Self(serde_json::from_str::<Snapshot>(snapshot)?.start()))
    }

    pub fn path(&self) -> Option<String> {
        match &self.0 {
            Recovery::Done => None,
            Recovery::Download(download) => Some(download.path.clone()),
            Recovery::Merge(merge) => Some(merge.path.clone()),
        }
    }

    pub fn download(
        &self,
        disk: Option<String>,
        displaced: bool,
        other_owner: Option<bool>,
    ) -> Result<String, JsError> {
        let Recovery::Download(download) = &self.0 else {
            return Err(JsError::new("Expected a download journal."));
        };
        Ok(serde_json::to_string(&download.plan(
            disk.as_deref(),
            displaced,
            other_owner,
        ))?)
    }

    pub fn merge(&self, disk: Option<String>) -> Result<String, JsError> {
        let Recovery::Merge(merge) = &self.0 else {
            return Err(JsError::new("Expected a merge journal."));
        };
        Ok(serde_json::to_string(&merge.plan(disk.as_deref()))?)
    }
}

//! The Wasm planner can await one Dexie transaction per verified page.
//! No file bytes, keys or paths cross this port.
use serde::{Deserialize, Serialize};
use sync_content::v3::{
    Block, FileDigest, Id,
    plan::{Assignment, Index, Origin},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../../src/store/ports').PlanIndex")]
    pub type PlanIndex;
    #[wasm_bindgen(method, catch, js_name = isEmpty)]
    async fn empty(this: &PlanIndex) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = find)]
    async fn lookup(this: &PlanIndex, fingerprint: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = reserve)]
    async fn put(this: &PlanIndex, objects: JsValue) -> Result<(), JsValue>;
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Object {
    id: Id,
    #[serde(skip_serializing_if = "Option::is_none")]
    fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verified: Option<bool>,
}

fn fingerprint(file: FileDigest) -> String {
    use std::fmt::Write;
    let mut text = format!("{}:", file.length);
    for byte in file.sha256 {
        write!(text, "{byte:02x}").unwrap();
    }
    text
}

impl Object {
    fn block(assignment: Assignment) -> Self {
        Self {
            id: assignment.block.id,
            fingerprint: Some(fingerprint(assignment.block.file())),
            verified: Some(assignment.origin == Origin::Verified),
        }
    }
}

impl PlanIndex {
    async fn write(&self, records: &[Object]) -> Result<(), JsValue> {
        let json = serde_json::to_string(records).map_err(|_| "Invalid index records")?;
        self.put(js_sys::JSON::parse(&json)?).await
    }
}

impl Index for PlanIndex {
    type Error = JsValue;
    async fn is_empty(&mut self) -> Result<bool, JsValue> {
        self.empty()
            .await?
            .as_bool()
            .ok_or_else(|| "Invalid index response".into())
    }

    async fn find(&mut self, file: FileDigest) -> Result<Option<Assignment>, JsValue> {
        let key = fingerprint(file);
        let value = self.lookup(&key).await?;
        if value.is_null() {
            return Ok(None);
        }
        let text = js_sys::JSON::stringify(&value)?
            .as_string()
            .ok_or("Invalid index response")?;
        let object: Object = serde_json::from_str(&text).map_err(|_| "Invalid index response")?;
        if object.fingerprint.as_ref() != Some(&key) {
            return Err("Wrong block fingerprint".into());
        }
        let length = u32::try_from(file.length).map_err(|_| "Invalid block length")?;
        let block = Block {
            id: object.id,
            length,
            sha256: file.sha256,
        };
        let origin = if object.verified.ok_or("Missing block origin")? {
            Origin::Verified
        } else {
            Origin::Fresh
        };
        Ok(Some(Assignment { block, origin }))
    }

    async fn reserve(&mut self, id: Id, block: Option<Assignment>) -> Result<(), JsValue> {
        if block.is_some_and(|a| a.block.id != id) {
            return Err("Mismatched index ID".into());
        }
        let object = block.map(Object::block).unwrap_or(Object {
            id,
            fingerprint: None,
            verified: None,
        });
        self.write(&[object]).await
    }

    async fn verified(&mut self, records: &[Block]) -> Result<(), JsValue> {
        let rows = records
            .iter()
            .map(|&block| {
                Object::block(Assignment {
                    block,
                    origin: Origin::Verified,
                })
            })
            .collect::<Vec<_>>();
        self.write(&rows).await
    }
}

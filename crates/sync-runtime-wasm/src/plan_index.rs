//! The Wasm planner can await one Dexie transaction per verified page.
//! No file bytes, keys or paths cross this port.
use js_sys::{Promise, Uint8Array};
use serde::{Deserialize, Serialize};
use sync_content::v3::{
    Block, FileDigest, Id, MAX_INDEX_CIPHER, Page,
    plan::{Assignment, Index, Origin},
};
use sync_resources::memory::Hold;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, spawn_local};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../../src/store/ports').PlanIndex")]
    #[derive(Clone)]
    pub type PlanIndex;
    #[wasm_bindgen(method, catch, js_name = isEmpty)]
    fn empty(this: &PlanIndex) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = find)]
    fn lookup(this: &PlanIndex, fingerprint: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = reserve)]
    fn put(this: &PlanIndex, objects: JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(extends = PlanIndex, typescript_type = "import('../../src/store/ports').PlanScratch")]
    pub type PlanScratch;
    #[wasm_bindgen(method, catch, js_name = rememberPage)]
    fn save(this: &PlanScratch, id: &str, records: &Uint8Array) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = loadPage)]
    fn read(this: &PlanScratch, id: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn close(this: &PlanScratch) -> Result<Promise, JsValue>;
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
        wait(self.put(js_sys::JSON::parse(&json)?)?).await.map(drop)
    }
}

impl Index for PlanIndex {
    type Error = JsValue;
    async fn is_empty(&mut self) -> Result<bool, JsValue> {
        wait(self.empty()?)
            .await?
            .as_bool()
            .ok_or_else(|| "Invalid index response".into())
    }

    async fn find(&mut self, file: FileDigest) -> Result<Option<Assignment>, JsValue> {
        let key = fingerprint(file);
        let value = wait(self.lookup(&key)?).await?;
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

// Retain the current stage until IndexedDB settles, even on cancellation.
async fn wait(promise: Promise) -> Result<JsValue, JsValue> {
    Hold::current()
        .until(JsFuture::from(promise), spawn_local)
        .await
}

pub struct Spill {
    scratch: PlanScratch,
    hold: Hold,
    closing: bool,
}

impl Spill {
    pub fn new(scratch: PlanScratch, hold: Hold) -> Self {
        Self {
            scratch,
            hold,
            closing: false,
        }
    }

    fn close_held(
        &mut self,
    ) -> Result<impl Future<Output = Result<JsValue, JsValue>> + use<>, JsValue> {
        let pending = self.scratch.close()?;
        self.closing = true;
        Ok(self
            .hold
            .clone()
            .until(JsFuture::from(pending), spawn_local))
    }
}

impl sync_runtime::application::blocks::manifest::Scratch for Spill {
    type Error = JsValue;
    type Index = PlanIndex;
    fn index(&self) -> PlanIndex {
        self.scratch.unchecked_ref::<PlanIndex>().clone()
    }
    fn full(error: &JsValue) -> bool {
        js_sys::Reflect::get(error, &"name".into()).is_ok_and(|name| name == "QuotaExceededError")
    }
    async fn remember(&self, id: Id, page: Page) -> Result<(), JsValue> {
        let records = Uint8Array::from(page.encode().as_slice());
        wait(self.scratch.save(&id.to_string(), &records)?)
            .await
            .map(drop)
    }
    async fn load(&self, id: Id) -> Result<Page, JsValue> {
        let bytes = wait(self.scratch.read(&id.to_string())?)
            .await?
            .dyn_into::<Uint8Array>()?;
        if bytes.buffer().byte_length() as usize > MAX_INDEX_CIPHER {
            return Err("Oversized scratch page".into());
        }
        Ok(Page::decode(&bytes.to_vec())?)
    }
    async fn close(mut self) -> Result<(), JsValue> {
        self.close_held()?.await.map(drop)
    }
}

impl Drop for Spill {
    fn drop(&mut self) {
        // Cancellation can drop the source outside the stage that opened it.
        if !self.closing
            && let Ok(held) = self.close_held()
        {
            spawn_local(async move {
                let _ = held.await;
            });
        }
    }
}

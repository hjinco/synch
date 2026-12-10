use sync_runtime::{
    coordinator::{Coordinator, Store},
    store::{EntryRow, Query},
};
use wasm_bindgen::prelude::*;

use crate::{connection::Io as Host, operations::Store as SyncStore};
use js_sys::{Object, WeakMap};
use std::cell::RefCell;
use sync_runtime::coordinator::Coordinators;

thread_local! {
    // An opaque token preserves JS object identity without rooting the store in Wasm.
    static IDS: WeakMap<Object, Object> = WeakMap::new_typed();
    static QUEUES: RefCell<Coordinators<Object>> = RefCell::default();
}

pub(crate) fn for_store(store: &impl JsCast) -> Coordinator {
    let store = store.unchecked_ref::<Object>();
    let id = IDS.with(|ids| {
        ids.get_checked(store).unwrap_or_else(|| {
            let id = Object::new();
            ids.set(store, &id);
            id
        })
    });
    QUEUES.with_borrow_mut(|queues| queues.for_store(id))
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, js_name=staleLocal)]
    fn stale_local(this: &Host) -> JsValue;
    #[wasm_bindgen(method, js_name=isStaleLocal)]
    pub(crate) fn is_stale_local(this: &Host, error: &JsValue) -> bool;
}

pub(crate) struct Owners {
    host: Host,
    tables: crate::store::Tables,
}

impl Host {
    pub(crate) fn owners(&self, store: &SyncStore) -> Owners {
        Owners {
            host: self.clone(),
            tables: store.clone().into(),
        }
    }
}

impl Store for Owners {
    type Error = JsValue;
    async fn owner(&self, path: &str) -> Result<Option<String>, JsValue> {
        let entry: Option<EntryRow> = self.tables.query(Query::EntryAt(path.into())).await?;
        Ok(entry.map(|entry| entry.entry_id))
    }
    async fn path(&self, id: &str) -> Result<Option<String>, JsValue> {
        let entry: Option<EntryRow> = self.tables.query(Query::Entry(id.into())).await?;
        Ok(entry
            .and_then(|entry| entry.path)
            .filter(|path| !path.is_empty()))
    }
    fn stale(&self) -> JsValue {
        self.host.stale_local()
    }
    fn changed(&self, error: &JsValue) -> bool {
        self.host.is_stale_local(error)
    }
}

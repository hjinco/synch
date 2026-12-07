use super::{RealtimeSession, Request, Subscription, decode};
use js_sys::Promise;
use wasm_bindgen::prelude::*;

// Bind the public session methods directly. Derive the JS argument and
// return types from the same contract used by the scheduler and both hosts.
#[wasm_bindgen]
impl RealtimeSession {
    #[wasm_bindgen(getter,js_name=serverCursor)]
    pub fn cursor(&self) -> f64 {
        self.state.borrow().cursor as f64
    }
    #[wasm_bindgen(getter,js_name=presenceSupported)]
    pub fn presence(&self) -> bool {
        self.state.borrow().presence
    }
    #[wasm_bindgen(getter,js_name=storageUsedBytes)]
    pub fn used(&self) -> f64 {
        self.state.borrow().storage.storage_used_bytes as f64
    }
    #[wasm_bindgen(getter,js_name=storageLimitBytes)]
    pub fn limit(&self) -> f64 {
        self.state.borrow().policy.storage_limit_bytes as f64
    }
    #[wasm_bindgen(getter,js_name=maxFileSizeBytes)]
    pub fn max_file(&self) -> f64 {
        self.state.borrow().policy.max_file_size_bytes as f64
    }
    #[wasm_bindgen(js_name=watchStorageStatus)]
    pub fn watch_storage(&self) -> Result<(), JsValue> {
        self.subscribe(Subscription::WatchStorage)
    }
    #[wasm_bindgen(js_name=unwatchStorageStatus)]
    pub fn unwatch_storage(&self) -> Result<(), JsValue> {
        self.subscribe(Subscription::UnwatchStorage)
    }
    #[wasm_bindgen(js_name=watchPresence)]
    pub fn watch_presence(&self, ids: Vec<String>) -> Result<(), JsValue> {
        self.subscribe(Subscription::WatchPresence(ids))
    }
    #[wasm_bindgen(js_name=unwatchPresence)]
    pub fn unwatch_presence(&self) -> Result<(), JsValue> {
        self.subscribe(Subscription::UnwatchPresence)
    }
    #[wasm_bindgen(js_name=clearPresence)]
    pub fn clear_presence(&self) -> Result<(), JsValue> {
        self.subscribe(Subscription::ClearPresence)
    }
    #[wasm_bindgen(js_name=updatePresence)]
    pub fn update_presence(
        &self,
        id: &str,
        #[wasm_bindgen(unchecked_param_type = "import('../realtime-contracts').PresenceSelection")]
        selection: JsValue,
    ) -> Result<(), JsValue> {
        self.subscribe(Subscription::UpdatePresence {
            entry_id: id.into(),
            selection: decode(selection)?,
        })
    }
    #[wasm_bindgen(js_name=detachLocalVault,unchecked_return_type="Promise<void>")]
    pub fn detach_vault(&self) -> Promise {
        self.request(Request::Detach, JsValue::UNDEFINED)
    }
    #[wasm_bindgen(js_name=listEntryStates,unchecked_return_type="ReturnType<SessionApi['listEntryStates']>")]
    pub fn list_entry_states(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Parameters<SessionApi['listEntryStates']>[0]")]
        input: JsValue,
    ) -> Promise {
        self.request(Request::States, input)
    }
    #[wasm_bindgen(js_name=listEntryVersions,unchecked_return_type="ReturnType<SessionApi['listEntryVersions']>")]
    pub fn list_entry_versions(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Parameters<SessionApi['listEntryVersions']>[0]")]
        input: JsValue,
    ) -> Promise {
        self.request(Request::Versions, input)
    }
    #[wasm_bindgen(js_name=listDeletedEntries,unchecked_return_type="ReturnType<SessionApi['listDeletedEntries']>")]
    pub fn list_deleted_entries(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Parameters<SessionApi['listDeletedEntries']>[0]")]
        input: JsValue,
    ) -> Promise {
        self.request(Request::Deleted, input)
    }
    #[wasm_bindgen(js_name=restoreEntryVersion,unchecked_return_type="ReturnType<SessionApi['restoreEntryVersion']>")]
    pub fn restore_entry_version(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Parameters<SessionApi['restoreEntryVersion']>[0]")]
        input: JsValue,
    ) -> Promise {
        self.request(Request::Restore, input)
    }
    #[wasm_bindgen(js_name=restoreEntryVersions,unchecked_return_type="ReturnType<SessionApi['restoreEntryVersions']>")]
    pub fn restore_entry_versions(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Parameters<SessionApi['restoreEntryVersions']>[0]")]
        input: JsValue,
    ) -> Promise {
        self.request(Request::RestoreMany, input)
    }
    #[wasm_bindgen(js_name=purgeDeletedEntries,unchecked_return_type="ReturnType<SessionApi['purgeDeletedEntries']>")]
    pub fn purge_deleted_entries(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Parameters<SessionApi['purgeDeletedEntries']>[0]")]
        input: JsValue,
    ) -> Promise {
        self.request(Request::Purge, input)
    }
    #[wasm_bindgen(js_name=commitMutation,unchecked_return_type="ReturnType<SessionApi['commitMutation']>")]
    pub fn commit_mutation(
        &self,
        #[wasm_bindgen(unchecked_param_type="Parameters<SessionApi['commitMutation']>[0]")] input:JsValue,
    ) -> Promise {
        self.request(Request::Commit, input)
    }
    #[wasm_bindgen(js_name=commitMutations,unchecked_return_type="ReturnType<SessionApi['commitMutations']>")]
    pub fn commit_mutations(
        &self,
        #[wasm_bindgen(unchecked_param_type = "Parameters<SessionApi['commitMutations']>[0]")]
        input: JsValue,
    ) -> Promise {
        self.request(Request::CommitMany, input)
    }
}

#[wasm_bindgen(typescript_custom_section)]
const API: &str = "type SessionApi = import('../realtime-contracts').SyncRealtimeSession;";

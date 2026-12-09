use super::{RealtimeSession, Subscription, decode, encode};
use sync_runtime::scheduler::connection;
use wasm_bindgen::prelude::*;

impl RealtimeSession {
    pub(crate) fn file_limit(&self) -> u64 {
        self.0.state.borrow().policy.max_file_size_bytes
    }
    pub(crate) fn status(&self) -> Result<JsValue, JsValue> {
        encode(&self.0.state.borrow().storage)
    }
}

impl connection::Socket for RealtimeSession {
    type Error = JsValue;
    type Selection = JsValue;
    fn cursor(&self) -> Result<u64, JsValue> {
        Ok(self.0.state.borrow().cursor)
    }
    fn supports_presence(&self) -> bool {
        self.0.state.borrow().presence
    }
    fn close(&self) -> Result<(), JsValue> {
        self.close()
    }
    fn storage(&self, watch: bool) -> Result<(), JsValue> {
        self.subscribe(if watch {
            Subscription::WatchStorage
        } else {
            Subscription::UnwatchStorage
        })
    }
    fn watch(&self, ids: Option<&[String]>) -> Result<(), JsValue> {
        self.subscribe(match ids {
            Some(ids) => Subscription::WatchPresence(ids.to_vec()),
            None => Subscription::UnwatchPresence,
        })
    }
    fn publish(&self, update: Option<(&str, &JsValue)>) -> Result<(), JsValue> {
        self.subscribe(match update {
            Some((id, selection)) => Subscription::UpdatePresence {
                entry_id: id.into(),
                selection: decode(selection.clone())?,
            },
            None => Subscription::ClearPresence,
        })
    }
}

use super::{RealtimeSession, Subscription, decode, encode};
use sync_runtime::scheduler::connection;
use wasm_bindgen::prelude::*;

impl RealtimeSession {
    pub(crate) async fn commit_v3(
        &self,
        items: &[sync_runtime::realtime::V3Mutation<'_>],
    ) -> Result<sync_runtime::push::commit::BatchReply, JsValue> {
        crate::local::decode(self.0.commit_v3(items).await?)
    }
    pub(crate) fn file_limit(&self) -> u64 {
        self.0.file_limit()
    }
    pub(crate) fn status(&self) -> Result<JsValue, JsValue> {
        encode(&self.0.storage())
    }
}

impl connection::Socket for RealtimeSession {
    type Error = JsValue;
    type Selection = JsValue;
    fn cursor(&self) -> Result<u64, JsValue> {
        Ok(self.0.cursor())
    }
    fn protocol_error() -> Self::Error {
        js_sys::Error::new("Unexpected sync protocol").into()
    }
    fn negotiated(&self) -> Result<sync_runtime::realtime::NegotiatedSession, JsValue> {
        self.0.negotiated()
    }
    fn close(&self) -> Result<(), JsValue> {
        self.close()
    }
    fn storage(&self, watch: bool) -> Result<(), JsValue> {
        self.0.subscribe(if watch {
            Subscription::WatchStorage
        } else {
            Subscription::UnwatchStorage
        })
    }
    fn watch(&self, ids: Option<&[String]>) -> Result<(), JsValue> {
        self.0.subscribe(match ids {
            Some(ids) => Subscription::WatchPresence(ids.to_vec()),
            None => Subscription::UnwatchPresence,
        })
    }
    fn publish(&self, update: Option<(&str, &JsValue)>) -> Result<(), JsValue> {
        self.0.subscribe(match update {
            Some((id, selection)) => Subscription::UpdatePresence {
                entry_id: id.into(),
                selection: decode(selection.clone())?,
            },
            None => Subscription::ClearPresence,
        })
    }
}

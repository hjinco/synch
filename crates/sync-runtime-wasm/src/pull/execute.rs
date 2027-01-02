use super::content::JsHost;
use super::encode;
use crate::platform::{Primitives, boolean};
use crate::recovery::JsRecovery;
use crate::store::Store;
use js_sys::{Error, Reflect};

use sync_runtime::transfer::events::FileStatus;
use sync_runtime::{
    execution::coordinator::Check,
    transfer::v2::pull::{
        Apply, Conflict, DiskExpectation, ExpectedFile, FileEvent, payload::Payload,
    },
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = crate::recovery::RecoveryHost, extends = Primitives)]
    #[derive(Clone)]
    pub type Host;
    #[wasm_bindgen(method, catch, js_name=onlyChild)]
    async fn only_child(this: &Host, path: &str) -> Result<JsValue, JsValue>;

}

pub(crate) struct Io {
    pub host: Host,
    pub store: Store,
    pub policy: crate::rules::Policy,
    pub content: super::content::Content,
}

impl Apply for Io {
    type Content = JsHost;
    type Recovery<'a> = JsRecovery<'a>;
    fn payload(&self, _: &str) -> Result<std::rc::Rc<Payload<JsHost>>, JsValue> {
        self.content.payload()
    }
    fn recovery_host<'a>(&'a self, check: Check<'a, JsValue>) -> Result<JsRecovery<'a>, JsValue> {
        JsRecovery::new(self.host.clone().into(), &self.store, &self.policy, check)
    }

    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        Primitives::hidden(self.host.as_ref(), path).await
    }
    async fn remove(&self, path: &str) -> Result<bool, JsValue> {
        sync_vault_io::remove(&Primitives::writer(self.host.as_ref()), path).await
    }
    async fn move_file(&self, from: &str, to: &str) -> Result<(), JsValue> {
        sync_vault_io::rename(&Primitives::writer(self.host.as_ref()), from, to).await
    }
    async fn only_child(&self, path: &str) -> Result<bool, JsValue> {
        boolean(self.host.only_child(path).await?)
    }
    async fn respell(&self, from: &str, to: &str) -> Result<(), JsValue> {
        sync_vault_io::respell(&Primitives::writer(self.host.as_ref()), from, to).await
    }
    async fn cleanup(&self, id: &str) -> Result<(), JsValue> {
        self.store.remove_journal(id).await
    }
    type Error = JsValue;
    type Tables = crate::store::Tables;
    fn tables(&self) -> &Self::Tables {
        &self.store
    }
    async fn hash(&self, path: &str) -> Result<Option<String>, JsValue> {
        self.content.hash(path).await
    }
    async fn install(&self, id: &str, expected: &DiskExpectation) -> Result<bool, JsValue> {
        self.content
            .install(id, expected, &Primitives::writer(self.host.as_ref()))
            .await
    }
    async fn conflict_copy(&self, path: &str) -> Result<bool, JsValue> {
        self.content
            .create_conflict_copy(path, &Primitives::writer(self.host.as_ref()))
            .await
    }
    fn destination(&self, id: &str) -> Result<ExpectedFile, JsValue> {
        self.content.destination(id)
    }
    fn event_gate(&self) -> &sync_runtime::local::events::EventGate {
        self.policy.host.engine.event_gate()
    }
    fn writable(&self, path: &str) -> Result<(), JsValue> {
        sync_vault_io::writable(&Primitives::writer(self.host.as_ref()), path)
    }
    fn event(&self, file: &FileEvent, status: FileStatus<'_>) -> Result<(), JsValue> {
        self.policy.host.files.event(
            sync_resources::transfer::Direction::Download,
            file.operation,
            &file.path,
            status,
        )
    }
    fn conflict(&self, event: &Conflict) -> Result<(), JsValue> {
        self.host.conflict(encode(event)?)
    }
    fn changed(&self, paths: Vec<String>) -> JsValue {
        self.host.changed(paths)
    }
    fn notification_error(&self, error: JsValue, notification: JsValue) -> JsValue {
        let combined = Error::new("Pull application and failure notification both failed");
        let _ = Reflect::set(&combined, &"cause".into(), &error);
        let _ = Reflect::set(&combined, &"notificationError".into(), &notification);
        combined.into()
    }
    fn invalidate(&self) {
        self.policy.host.live.invalidate_replay(&self.policy)
    }
    fn queued(&self) -> Result<(), JsValue> {
        self.policy.host.notify_local()
    }
}

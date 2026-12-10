use super::content::JsHost;
use super::encode;
use crate::operations::Store;
use crate::platform::{Primitives, boolean};
use crate::recovery::JsRecovery;
use js_sys::{Error, Reflect};

use sync_runtime::diagnostics::files::FileStatus::*;
use sync_runtime::pull::{Apply, Conflict, ExpectedFile, FileEvent, payload::Payload};
use sync_runtime::vault;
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
    fn recovery_host<'a>(
        &'a self,
        check: sync_runtime::pull::Check<'a, JsValue>,
    ) -> Result<JsRecovery<'a>, JsValue> {
        JsRecovery::new(
            self.host.clone().into(),
            self.store.clone(),
            &self.policy,
            check,
        )
    }

    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        Primitives::hidden(self.host.as_ref(), path).await
    }
    async fn remove(&self, path: &str) -> Result<bool, JsValue> {
        vault::remove(&Primitives::writer(self.host.as_ref()), path).await
    }
    async fn move_file(&self, from: &str, to: &str) -> Result<(), JsValue> {
        vault::rename(&Primitives::writer(self.host.as_ref()), from, to).await
    }
    async fn only_child(&self, path: &str) -> Result<bool, JsValue> {
        boolean(self.host.only_child(path).await?)
    }
    async fn respell(&self, from: &str, to: &str) -> Result<(), JsValue> {
        vault::respell(&Primitives::writer(self.host.as_ref()), from, to).await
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
    async fn install(&self, id: &str) -> Result<(), JsValue> {
        self.content
            .install(id, async |path, bytes| {
                vault::write(&Primitives::writer(self.host.as_ref()), path, bytes).await
            })
            .await
    }
    async fn conflict_copy(&self, path: &str) -> Result<bool, JsValue> {
        let bytes = self.content.conflict_copy(path)?;
        vault::create(
            &Primitives::writer(self.host.as_ref()),
            path,
            &bytes,
            &Primitives::uuid(self.host.as_ref())?,
        )
        .await
    }
    fn destination(&self, id: &str) -> Result<ExpectedFile, JsValue> {
        self.content.destination(id)
    }
    fn event_gate(&self) -> &sync_runtime::local::events::EventGate {
        self.policy.host.engine.event_gate()
    }
    fn writable(&self, path: &str) -> Result<(), JsValue> {
        vault::writable(&Primitives::writer(self.host.as_ref()), path)
    }
    fn started(&self, file: &FileEvent) -> Result<(), JsValue> {
        Primitives::download_log(self.host.as_ref()).event(
            file.operation,
            &file.path,
            FileSyncStarted,
        )
    }
    fn completed(&self, file: &FileEvent) -> Result<(), JsValue> {
        Primitives::download_log(self.host.as_ref()).event(
            file.operation,
            &file.path,
            FileSyncCompleted {
                revision: file.revision,
            },
        )
    }
    fn conflict(&self, event: &Conflict) -> Result<(), JsValue> {
        self.host.conflict(encode(event)?)
    }
    fn failed(&self, file: &FileEvent, reason: &str) -> Result<(), JsValue> {
        Primitives::download_log(self.host.as_ref()).event(
            file.operation,
            &file.path,
            FileSyncFailed { reason },
        )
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

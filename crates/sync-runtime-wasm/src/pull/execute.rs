use super::content::JsHost;
use super::encode;
use crate::operations::Store;
use crate::platform::{Primitives, boolean};
use crate::recovery::JsRecovery;
use js_sys::{Error, Reflect};
use sync_platform::Content as _;
use sync_runtime::diagnostics::files::FileStatus::*;
use sync_runtime::pull::{
    Apply, Conflict, ExpectedFile, FileEvent,
    payload::{Loaded, Payload},
};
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

pub(super) struct Io {
    pub host: Host,
    pub store: Store,
    pub policy: crate::rules::Policy,
    pub content: super::content::Content,
    pub slot: usize,
}

impl Io {
    fn blob(&self, id: &str) -> Result<std::rc::Rc<Loaded<JsHost>>, JsValue> {
        self.payload(id)?.blob(id)
    }
}

impl Apply for Io {
    type Content = JsHost;
    type Recovery<'a> = JsRecovery<'a>;
    fn payload(&self, _: &str) -> Result<std::rc::Rc<Payload<JsHost>>, JsValue> {
        self.content.slot(self.slot)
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
        self.content.hash(self.slot, path).await
    }
    async fn install(&self, id: &str) -> Result<(), JsValue> {
        let blob = self.blob(id)?;
        let host = &self.content.host;
        host.begin(&blob.transfer, "write").await?;
        let result = vault::write(
            &Primitives::writer(self.host.as_ref()),
            &blob.path,
            &blob.bytes,
        )
        .await;
        host.finish_stage(&blob.transfer, "write", result, |_| true)
    }
    async fn conflict_copy(&self, path: &str) -> Result<bool, JsValue> {
        let bytes = {
            let payload = self.content.slot(self.slot)?;
            let copies = payload.copies.borrow();
            copies
                .get(path)
                .cloned()
                .ok_or_else(|| Error::new("Missing conflict copy"))?
        };
        vault::create(
            &Primitives::writer(self.host.as_ref()),
            path,
            &bytes,
            &Primitives::uuid(self.host.as_ref())?,
        )
        .await
    }
    fn destination(&self, id: &str) -> Result<ExpectedFile, JsValue> {
        let blob = self.blob(id)?;
        Ok(ExpectedFile {
            path: blob.path.clone(),
            hash: Some(blob.hash.clone()),
        })
    }
    fn event_gate(&self) -> &sync_runtime::local::events::EventGate {
        &self.policy.host.engine.core.event_gate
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
        self.policy.host.resources.invalidate_replay(&self.policy)
    }
    fn queued(&self) -> Result<(), JsValue> {
        self.policy.host.notify_local()
    }
}

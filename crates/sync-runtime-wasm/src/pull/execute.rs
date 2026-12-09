use super::content::JsHost;
use crate::operations::Store;
use crate::recovery::JsRecovery;
use sync_runtime::recovery::host::{
    Download, InstallPlan, commit_merge, install_download, preserve_merge, replace_text,
};

use super::encode;
use crate::platform::{Primitives, boolean};
use js_sys::{Error, Reflect};
use sync_platform::Content as _;
use sync_runtime::diagnostics::files::FileStatus::*;
use sync_runtime::pull::{
    Apply, Conflict, ExpectedFile, FileEvent,
    payload::{Loaded, Payload, Prepared},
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
    fn recovery_host(&self) -> Result<JsRecovery, JsValue> {
        JsRecovery::new(
            self.host.clone().into(),
            self.store.clone(),
            self.policy.clone(),
        )
    }

    /// Reads the prepared content of `id` in this port's slot.
    fn with_blob<T>(
        &self,
        id: &str,
        read: impl FnOnce(&Payload<JsHost>, &Loaded<JsHost>) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        let payload = self.content.slot(self.slot)?;
        let blobs = payload.blobs.borrow();
        let blob = blobs
            .get(id)
            .ok_or_else(|| Error::new("Missing prepared pull content"))?;
        read(&payload, blob)
    }
}

impl Apply for Io {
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
    async fn preserve(&self, id: &str) -> Result<bool, JsValue> {
        let (intent, merged, reservation) =
            self.with_blob(id, |payload, blob| match &blob.merge {
                Some(Prepared::KeepSource { bytes, intent }) => {
                    Ok((intent.clone(), bytes.clone(), payload.reservation.clone()))
                }
                _ => Err(Error::new("Missing preserved merge").into()),
            })?;
        preserve_merge(&self.recovery_host()?, reservation, &intent, merged).await
    }
    async fn hash(&self, path: &str) -> Result<Option<String>, JsValue> {
        self.content.hash(self.slot, path).await
    }
    async fn install(&self, id: &str) -> Result<(), JsValue> {
        let (path, bytes, transfer) = self.with_blob(id, |_, blob| {
            Ok((
                blob.path.clone(),
                blob.bytes.clone(),
                blob.transfer.clone().unwrap_or_default(),
            ))
        })?;
        let host = &self.content.host;
        host.begin(&transfer, "write").await?;
        let result = vault::write(&Primitives::writer(self.host.as_ref()), &path, &bytes).await;
        host.finish_stage(&transfer, "write", result, |_| true)
    }
    async fn journal(
        &self,
        id: &str,
        expected: Option<&str>,
        pending: Option<&str>,
        local_path: Option<&str>,
        text: bool,
    ) -> Result<(), JsValue> {
        let (plan, bytes, transfer, ciphertext, source, reservation) =
            self.with_blob(id, |payload, blob| {
                let source = match &blob.merge {
                    Some(Prepared::RemoteText { source }) => Some(source.clone()),
                    _ => None,
                };
                Ok((
                    blob.plan.clone(),
                    blob.bytes.clone(),
                    blob.transfer.clone().unwrap_or_default(),
                    blob.journal.clone(),
                    source,
                    payload.reservation.clone(),
                ))
            })?;
        let recovery = self.recovery_host()?;
        install_download(
            &recovery,
            Download {
                plan: &plan,
                bytes: &bytes,
                transfer: &transfer,
                ciphertext: ciphertext.as_ref(),
            },
            InstallPlan {
                expected,
                pending,
                text,
                merge_source: source.as_ref(),
                local_path,
            },
            &reservation,
        )
        .await
    }
    /// Writes the merge or remote text only while the local text is unchanged.
    async fn replace(&self, id: &str, local: bool) -> Result<(), JsValue> {
        let (path, source, bytes, intent, transfer) = self.with_blob(id, |_, blob| {
            let transfer = blob.transfer.clone().unwrap_or_default();
            match (&blob.merge, local) {
                (
                    Some(Prepared::Local {
                        source,
                        bytes,
                        intent,
                    }),
                    true,
                ) => Ok((
                    blob.path.clone(),
                    source.clone(),
                    bytes.clone(),
                    Some(intent.clone()),
                    transfer,
                )),
                (Some(Prepared::RemoteText { source }), false) => Ok((
                    blob.path.clone(),
                    source.clone(),
                    blob.bytes.clone(),
                    None,
                    transfer,
                )),
                _ => Err(Error::new("Missing conditional pull write").into()),
            }
        })?;
        replace_text(
            &self.recovery_host()?,
            &path,
            &source,
            &bytes,
            &transfer,
            intent.as_deref(),
        )
        .await
    }
    async fn commit_merge(&self, id: &str) -> Result<(), JsValue> {
        let intent = self.with_blob(id, |_, blob| match &blob.merge {
            Some(Prepared::Local { intent, .. }) => Ok(intent.clone()),
            _ => Err(Error::new("Missing local merge").into()),
        })?;
        commit_merge(&self.recovery_host()?, &intent).await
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
        self.with_blob(id, |_, blob| {
            Ok(ExpectedFile {
                path: blob.path.clone(),
                hash: Some(blob.hash.clone()),
            })
        })
    }
    fn event_gate(&self) -> &sync_runtime::local::events::EventGate {
        &self.policy.host.engine.core.event_gate
    }
    fn check(&self) -> Result<(), JsValue> {
        self.policy.check("pull")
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

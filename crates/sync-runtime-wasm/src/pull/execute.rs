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
use sync_runtime::vault;
use sync_runtime::{
    pull::{
        Apply, Conflict, ExpectedFile, FileEvent, Remote, Row,
        payload::{Loaded, Payload, Prepared},
    },
    store::{EntryRow, Mutation, Op, Query, RemoteRow},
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

pub(super) struct Io {
    pub host: Host,
    pub store: Store,
    pub policy: crate::rules::Policy,
    pub content: super::content::Content,
    pub slot: usize,
}

impl Io {
    async fn run(&self, op: Op) -> Result<(), JsValue> {
        self.store.run(op).await.map(drop)
    }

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
    type Remote = RemoteRow;
    type Local = Row;
    type Dirty = Mutation;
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
    async fn remote(&self, id: &str) -> Result<Option<RemoteRow>, JsValue> {
        self.store.query(Query::Remote(id.into())).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Local(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<Option<Mutation>, JsValue> {
        self.store.query(Query::Dirty(id.into())).await
    }
    async fn restore_remote(&self, row: &RemoteRow) -> Result<(), JsValue> {
        self.run(Op::ApplyRemote(row.clone())).await
    }
    async fn restore_local(&self, row: &Row) -> Result<(), JsValue> {
        self.run(Op::ApplyLocal(row.clone())).await
    }
    async fn restore_dirty(&self, row: &Mutation) -> Result<(), JsValue> {
        self.run(Op::MarkDirty {
            mutation: row.clone(),
            require_base_blob: false,
        })
        .await
    }
    fn local_path(&self, row: &Row) -> Result<Option<String>, JsValue> {
        Ok(row.path.clone())
    }
    fn mutation_id(&self, row: &Mutation) -> Result<String, JsValue> {
        Ok(row.mutation_id.clone())
    }
    async fn clear_remote(&self, id: &str) -> Result<(), JsValue> {
        self.run(Op::ClearRemote(id.into())).await
    }
    async fn clear_local(&self, id: &str) -> Result<(), JsValue> {
        self.run(Op::ClearLocal(id.into())).await
    }
    async fn clear_dirty(&self, mutation: &str) -> Result<(), JsValue> {
        self.run(Op::ClearMutation(mutation.into())).await
    }
    async fn delete_entry(&self, id: &str) -> Result<(), JsValue> {
        self.run(Op::Delete(id.into())).await
    }
    async fn save_remote(&self, row: &Remote) -> Result<(), JsValue> {
        self.run(Op::RecordSkipped(row.clone())).await
    }
    /// A moved file no longer occupies its old remote path. A tombstone keeps it.
    async fn release_remote_path(&self, row: &RemoteRow) -> Result<(), JsValue> {
        let path = if row.deleted { row.path.clone() } else { None };
        self.run(Op::ApplyRemote(RemoteRow {
            path,
            ..row.clone()
        }))
        .await
    }
    async fn upsert(&self, row: &Row, local_path: Option<&str>) -> Result<(), JsValue> {
        let entry = EntryRow {
            entry_id: row.entry_id.clone(),
            path: row.path.clone(),
            revision: row
                .revision
                .ok_or_else(|| Error::new("Missing pulled revision"))?,
            blob_id: row.blob_id.clone(),
            hash: row.hash.clone(),
            deleted: row.deleted,
            updated_at: row.updated_at,
            local_mtime: row.local_mtime,
            local_size: row.local_size,
        };
        self.run(Op::Upsert {
            entry,
            local_path: local_path.map(Into::into),
            with_blob: false,
        })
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

use super::content::JsHost;
use crate::operations::Store;
use crate::recovery::JsRecovery;
use sync_runtime::recovery::{
    host::{
        Download, Host as _, InstallPlan, Intent, MergeIntent, MergeReplay, Replaying, Stored,
        commit_merge, install_download,
    },
    preserve,
};

fn from_value<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> Result<T, JsValue> {
    serde_json::from_value(value)
        .map_err(|e| Error::new(&format!("Invalid merge intent: {e}")).into())
}
use super::{decode, encode};
use crate::platform::FileEvents;
use js_sys::{Error, Function, Reflect, Uint8Array};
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
    #[wasm_bindgen(extends = FileEvents)]
    pub(super) type Host;
    #[wasm_bindgen(method, catch)]
    async fn cleanup(this: &Host, store: &Store, id: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeCopy)]
    async fn write_copy(this: &Host, path: &str, bytes: &Uint8Array) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeFile)]
    async fn write_file(
        this: &Host,
        path: &str,
        bytes: &Uint8Array,
        transfer: &JsValue,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn recovery(this: &Host, store: &Store) -> Result<crate::recovery::RecoveryHost, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn suppress(this: &Host, paths: Vec<String>) -> Result<Function, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn check(this: &Host, version: Option<f64>) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn writable(this: &Host, path: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn conflict(this: &Host, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn changed(this: &Host, paths: Vec<String>) -> JsValue;
    #[wasm_bindgen(method)]
    fn invalidate(this: &Host, store: &Store);
    #[wasm_bindgen(method, catch)]
    fn queued(this: &Host) -> Result<(), JsValue>;
}

fn remote(row: &Remote) -> RemoteRow {
    RemoteRow {
        entry_id: row.entry_id.clone(),
        path: row.path.clone(),
        revision: row.revision,
        blob_id: row.blob_id.clone(),
        hash: row.hash.clone(),
        deleted: row.deleted,
        updated_at: row.updated_at,
    }
}

pub(super) struct Io {
    pub host: Host,
    pub runtime: crate::scheduler::Run,
    pub epoch: u64,
    pub store: Store,
    pub version: Option<f64>,
    pub content: super::content::Content,
    pub slot: usize,
}

impl Io {
    fn host(&self) -> &Host {
        &self.host
    }

    async fn run(&self, op: Op) -> Result<(), JsValue> {
        self.store.run(op).await.map(drop)
    }

    fn recovery_host(&self) -> Result<JsRecovery, JsValue> {
        JsRecovery::new(self.host.recovery(&self.store)?)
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

host_methods!(Host, Io::host, Apply {
    hidden(path: &str) -> bool;
    remove(path: &str) -> bool;
    move_file => moveFile(from: &str, to: &str) -> ();
    only_child => onlyChild(path: &str) -> bool;
    respell(from: &str, to: &str) -> ();
}
    async fn cleanup(&self, id: &str) -> Result<(), JsValue> { self.host.cleanup(&self.store, id).await }
    type Error = JsValue;
    type Remote = RemoteRow;
    type Local = Row;
    type Dirty = Mutation;
    type Suppression = Function;
    async fn preserve(&self, id: &str) -> Result<bool, JsValue> {
        let (intent, merged, reservation) = self.with_blob(id, |payload, blob| match &blob.merge {
            Some(Prepared::KeepSource { hash, bytes, intent }) => Ok((
                intent.clone(),
                (hash.clone(), bytes.clone()),
                payload.reservation.clone(),
            )),
            _ => Err(Error::new("Missing preserved merge").into()),
        })?;
        let intent: MergeIntent = from_value(intent)?;
        let recovery = self.recovery_host()?;
        recovery
            .put_journal(&Stored { intent: Intent::Merge(intent.clone()), source: None, target: None })
            .await?;
        let path = intent.path.clone();
        let hash = merged.0.clone();
        let replay = MergeReplay::new(&recovery, reservation, intent, Some(merged));
        let base = replay.base().clone();
        preserve(&Replaying::Merge(replay), &base, &path, &hash).await
    }
    async fn hash(&self, path: &str) -> Result<Option<String>, JsValue> {
        self.content.hash(self.slot, path).await
    }
    async fn install(&self, id: &str) -> Result<(), JsValue> {
        let (path, bytes, transfer) = self.with_blob(id, |_, blob| {
            Ok((blob.path.clone(), blob.bytes.0.clone(), blob.transfer.clone().unwrap_or(JsValue::UNDEFINED)))
        })?;
        self.host.write_file(&path, &bytes, &transfer).await
    }
    async fn journal(
        &self,
        id: &str,
        expected: Option<&str>,
        pending: Option<&str>,
        local_path: Option<&str>,
        text: bool,
    ) -> Result<(), JsValue> {
        let (plan, bytes, transfer, ciphertext, source, reservation) = self.with_blob(id, |payload, blob| {
            let source = match &blob.merge {
                Some(Prepared::RemoteText { source }) => Some(source.clone()),
                _ => None,
            };
            Ok((
                blob.plan.clone(),
                blob.bytes.clone(),
                blob.transfer.clone().unwrap_or(JsValue::UNDEFINED),
                blob.journal.clone(),
                source,
                payload.reservation.clone(),
            ))
        })?;
        let recovery = self.recovery_host()?;
        install_download(
            &recovery,
            Download { plan: &plan, bytes: &bytes, transfer: &transfer, ciphertext: ciphertext.as_ref() },
            InstallPlan { expected, pending, text, merge_source: source.as_ref(), local_path },
            &reservation,
        )
        .await
    }
    /// Writes the merge or remote text only while the local text is unchanged.
    async fn replace(&self, id: &str, local: bool) -> Result<(), JsValue> {
        let (path, source, bytes, intent, transfer) = self.with_blob(id, |_, blob| {
            let transfer = blob.transfer.clone().unwrap_or(JsValue::UNDEFINED);
            match (&blob.merge, local) {
                (Some(Prepared::Local { source, bytes, intent }), true) => {
                    Ok((blob.path.clone(), source.clone(), bytes.clone(), Some(intent.clone()), transfer))
                }
                (Some(Prepared::RemoteText { source }), false) => {
                    Ok((blob.path.clone(), source.clone(), blob.bytes.clone(), None, transfer))
                }
                _ => Err(Error::new("Missing conditional pull write").into()),
            }
        })?;
        let recovery = self.recovery_host()?;
        let intent = intent.map(from_value::<MergeIntent>).transpose()?;
        let stored = |installed: bool| {
            intent.clone().map(|mut intent| {
                intent.installed = installed.then_some(true);
                Stored { intent: Intent::Merge(intent), source: None, target: None }
            })
        };
        if let Some(journal) = stored(false) {
            recovery.put_journal(&journal).await?;
        }
        use sync_platform::Content as _;
        recovery.begin(&transfer, "write").await?;
        let installed = recovery.replace_if_unchanged(&path, &source, &bytes).await;
        recovery.end(&transfer, "write", matches!(installed, Ok(true)));
        if !installed? {
            if let Some(intent) = &intent {
                recovery.remove_journal(&intent.entry_id).await?;
            }
            return Err(recovery.changed(vec![path]));
        }
        if let Some(journal) = stored(true) {
            recovery.put_journal(&journal).await?;
        }
        Ok(())
    }
    async fn commit_merge(&self, id: &str) -> Result<(), JsValue> {
        let intent = self.with_blob(id, |_, blob| match &blob.merge {
            Some(Prepared::Local { intent, .. }) => Ok(intent.clone()),
            _ => Err(Error::new("Missing local merge").into()),
        })?;
        commit_merge(&self.recovery_host()?, &from_value(intent)?).await
    }
    async fn conflict_copy(&self, path: &str) -> Result<(), JsValue> {
        let bytes = {
            let payload = self.content.slot(self.slot)?;
            let copies = payload.copies.borrow();
            copies.get(path).map(|bytes| bytes.0.clone()).ok_or_else(|| Error::new("Missing conflict copy"))?
        };
        self.host.write_copy(path, &bytes).await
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
        self.run(Op::MarkDirty { mutation: row.clone(), require_base_blob: false }).await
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
        self.run(Op::ApplyRemote(remote(row))).await
    }
    /// A moved file no longer occupies its old remote path. A tombstone keeps it.
    async fn release_remote_path(&self, row: &RemoteRow) -> Result<(), JsValue> {
        let path = if row.deleted { row.path.clone() } else { None };
        self.run(Op::ApplyRemote(RemoteRow { path, ..row.clone() })).await
    }
    async fn upsert(&self, row: &Row, local_path: Option<&str>) -> Result<(), JsValue> {
        let entry = EntryRow {
            entry_id: row.entry_id.clone(),
            path: row.path.clone(),
            revision: row.revision.ok_or_else(|| Error::new("Missing pulled revision"))?,
            blob_id: row.blob_id.clone(),
            hash: row.hash.clone(),
            deleted: row.deleted,
            updated_at: row.updated_at,
            local_mtime: row.local_mtime,
            local_size: row.local_size,
        };
        self.run(Op::Upsert { entry, local_path: local_path.map(Into::into), with_blob: false }).await
    }

    fn destination(&self, id: &str) -> Result<ExpectedFile, JsValue> {
        self.with_blob(id, |_, blob| Ok(ExpectedFile { path: blob.path.clone(), hash: Some(blob.hash.clone()) }))
    }
    fn suppress(&self, paths: &[String]) -> Result<Function, JsValue> { self.host.suppress(paths.to_vec()) }
    fn release(&self, scope: Function) -> Result<(), JsValue> { scope.call0(&JsValue::UNDEFINED).map(drop) }
    fn check(&self) -> Result<(), JsValue> {
        self.runtime.check_store_for(self.epoch, "pull")?;
        self.host.check(self.version)
    }
    fn writable(&self, path: &str) -> Result<(), JsValue> { self.host.writable(path) }
    fn started(&self, file: &FileEvent) -> Result<(), JsValue> { FileEvents::started(&self.host, encode(&file.operation)?, &file.path) }
    fn completed(&self, file: &FileEvent) -> Result<(), JsValue> { FileEvents::completed(&self.host, encode(&file.operation)?, &file.path, file.revision as f64) }
    fn conflict(&self, event: &Conflict) -> Result<(), JsValue> { self.host.conflict(encode(event)?) }
    fn failed(&self, file: &FileEvent) -> Result<(), JsValue> { FileEvents::failed(&self.host, encode(&file.operation)?, &file.path, "apply_failed") }
    fn changed(&self, paths: Vec<String>) -> JsValue { self.host.changed(paths) }
    fn notification_error(&self, error: JsValue, notification: JsValue) -> JsValue {
        let combined = Error::new("Pull application and failure notification both failed");
        let _ = Reflect::set(&combined, &"cause".into(), &error);
        let _ = Reflect::set(&combined, &"notificationError".into(), &notification);
        combined.into()
    }
    fn invalidate(&self) { self.host.invalidate(&self.store) }
    fn queued(&self) -> Result<(), JsValue> { self.host.queued() }
);

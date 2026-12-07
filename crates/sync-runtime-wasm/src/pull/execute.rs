use super::content::JsHost;
use super::{decode, encode};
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
    pub(super) type Io;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &Io) -> crate::store::Tables;
    /// A fresh handle each call. Rust takes ownership of it.
    #[wasm_bindgen(method, catch)]
    fn content(this: &Io) -> Result<super::PullContent, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn slot(this: &Io) -> usize;
    #[wasm_bindgen(method, catch, js_name = writeCopy)]
    async fn write_copy(this: &Io, path: &str, bytes: &Uint8Array) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeFile)]
    async fn write_file(
        this: &Io,
        path: &str,
        bytes: &Uint8Array,
        transfer: &JsValue,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = journalWrite)]
    async fn journal_write(
        this: &Io,
        write: JsValue,
        install: JsValue,
        reservation: &JsValue,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = replaceText)]
    async fn replace_text(
        this: &Io,
        path: &str,
        source: &Uint8Array,
        bytes: &Uint8Array,
        intent: JsValue,
        transfer: &JsValue,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = preserveMerge)]
    async fn preserve_merge(
        this: &Io,
        intent: JsValue,
        merged: JsValue,
        reservation: &JsValue,
    ) -> Result<crate::recovery::Preservation, JsValue>;
    #[wasm_bindgen(method, catch, js_name = commitMerge)]
    async fn commit_merge_js(this: &Io, intent: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn suppress(this: &Io, paths: Vec<String>) -> Result<Function, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn check(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn writable(this: &Io, path: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn started(this: &Io, file: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn completed(this: &Io, file: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn conflict(this: &Io, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn failed(this: &Io, file: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn changed(this: &Io, paths: Vec<String>) -> JsValue;
    #[wasm_bindgen(method)]
    fn invalidate(this: &Io);
    #[wasm_bindgen(method, catch)]
    fn queued(this: &Io) -> Result<(), JsValue>;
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

impl Io {
    async fn run(&self, op: Op) -> Result<(), JsValue> {
        self.tables().run(op).await.map(drop)
    }

    /// Reads the prepared content of `id` in this port's slot.
    fn with_blob<T>(
        &self,
        id: &str,
        read: impl FnOnce(&Payload<JsHost>, &Loaded<JsHost>) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        let payload = self.content()?.0.slot(self.slot())?;
        let blobs = payload.blobs.borrow();
        let blob = blobs
            .get(id)
            .ok_or_else(|| Error::new("Missing prepared pull content"))?;
        read(&payload, blob)
    }
}

methods!(Apply {
    hidden(path: &str) -> bool;
    remove(path: &str) -> bool;
    move_file => moveFile(from: &str, to: &str) -> ();
    only_child => onlyChild(path: &str) -> bool;
    respell(from: &str, to: &str) -> ();
    cleanup(id: &str) -> ();
}
    type Error = JsValue;
    type Remote = RemoteRow;
    type Local = Row;
    type Dirty = Mutation;
    type Suppression = Function;
    async fn preserve(&self, id: &str) -> Result<bool, JsValue> {
        let (intent, merged, reservation) = self.with_blob(id, |payload, blob| match &blob.merge {
            Some(Prepared::KeepSource { hash, bytes, intent }) => {
                let merged = js_sys::Object::new();
                Reflect::set(&merged, &"hash".into(), &hash.into())?;
                Reflect::set(&merged, &"bytes".into(), &bytes.0)?;
                Ok((encode(intent)?, merged.into(), payload.reservation.clone()))
            }
            _ => Err(Error::new("Missing preserved merge").into()),
        })?;
        self.preserve_merge(intent, merged, &reservation).await?.run().await
    }
    async fn hash(&self, path: &str) -> Result<Option<String>, JsValue> {
        self.content()?.0.hash(self.slot(), path).await
    }
    async fn install(&self, id: &str) -> Result<(), JsValue> {
        let (path, bytes, transfer) = self.with_blob(id, |_, blob| {
            Ok((blob.path.clone(), blob.bytes.0.clone(), blob.transfer.clone().unwrap_or(JsValue::UNDEFINED)))
        })?;
        self.write_file(&path, &bytes, &transfer).await
    }
    async fn journal(
        &self,
        id: &str,
        expected: Option<&str>,
        pending: Option<&str>,
        local_path: Option<&str>,
        text: bool,
    ) -> Result<(), JsValue> {
        let (write, source, reservation) = self.with_blob(id, |payload, blob| {
            let write = encode(&serde_json::json!({ "plan": blob.plan }))?;
            Reflect::set(&write, &"bytes".into(), &blob.bytes.0)?;
            Reflect::set(&write, &"transfer".into(), blob.transfer.as_ref().unwrap_or(&JsValue::UNDEFINED))?;
            if let Some(journal) = &blob.journal {
                Reflect::set(&write, &"journalCiphertext".into(), &journal.0)?;
            }
            let source = match &blob.merge {
                Some(Prepared::RemoteText { source }) => Some(source.0.clone()),
                _ => None,
            };
            Ok((write, source, payload.reservation.clone()))
        })?;
        let install = encode(&serde_json::json!({
            "expectedHash": expected,
            "pendingMutationId": pending,
            "text": text,
            "localPath": local_path,
        }))?;
        if let Some(source) = source {
            Reflect::set(&install, &"mergeSource".into(), &source)?;
        }
        self.journal_write(write, install, &reservation).await
    }
    async fn replace(&self, id: &str, local: bool) -> Result<(), JsValue> {
        let (path, source, bytes, intent, transfer) = self.with_blob(id, |_, blob| {
            let transfer = blob.transfer.clone().unwrap_or(JsValue::UNDEFINED);
            match (&blob.merge, local) {
                (Some(Prepared::Local { source, bytes, intent }), true) => {
                    Ok((blob.path.clone(), source.0.clone(), bytes.0.clone(), encode(intent)?, transfer))
                }
                (Some(Prepared::RemoteText { source }), false) => {
                    Ok((blob.path.clone(), source.0.clone(), blob.bytes.0.clone(), JsValue::NULL, transfer))
                }
                _ => Err(Error::new("Missing conditional pull write").into()),
            }
        })?;
        self.replace_text(&path, &source, &bytes, intent, &transfer).await
    }
    async fn commit_merge(&self, id: &str) -> Result<(), JsValue> {
        let intent = self.with_blob(id, |_, blob| match &blob.merge {
            Some(Prepared::Local { intent, .. }) => encode(intent),
            _ => Err(Error::new("Missing local merge").into()),
        })?;
        self.commit_merge_js(intent).await
    }
    async fn conflict_copy(&self, path: &str) -> Result<(), JsValue> {
        let bytes = {
            let payload = self.content()?.0.slot(self.slot())?;
            let copies = payload.copies.borrow();
            copies.get(path).map(|bytes| bytes.0.clone()).ok_or_else(|| Error::new("Missing conflict copy"))?
        };
        self.write_copy(path, &bytes).await
    }
    async fn remote(&self, id: &str) -> Result<Option<RemoteRow>, JsValue> {
        self.tables().query(Query::Remote(id.into())).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.tables().query(Query::Local(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<Option<Mutation>, JsValue> {
        self.tables().query(Query::Dirty(id.into())).await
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
        self.run(Op::Upsert { entry, local_path: local_path.map(Into::into) }).await
    }

    fn destination(&self, id: &str) -> Result<ExpectedFile, JsValue> {
        self.with_blob(id, |_, blob| Ok(ExpectedFile { path: blob.path.clone(), hash: Some(blob.hash.clone()) }))
    }
    fn suppress(&self, paths: &[String]) -> Result<Function, JsValue> { self.suppress(paths.to_vec()) }
    fn release(&self, scope: Function) -> Result<(), JsValue> { scope.call0(&JsValue::UNDEFINED).map(drop) }
    fn check(&self) -> Result<(), JsValue> { self.check() }
    fn writable(&self, path: &str) -> Result<(), JsValue> { self.writable(path) }
    fn started(&self, file: &FileEvent) -> Result<(), JsValue> { self.started(encode(file)?) }
    fn completed(&self, file: &FileEvent) -> Result<(), JsValue> { self.completed(encode(file)?) }
    fn conflict(&self, event: &Conflict) -> Result<(), JsValue> { self.conflict(encode(event)?) }
    fn failed(&self, file: &FileEvent) -> Result<(), JsValue> { self.failed(encode(file)?) }
    fn changed(&self, paths: Vec<String>) -> JsValue { self.changed(paths) }
    fn notification_error(&self, error: JsValue, notification: JsValue) -> JsValue {
        let combined = Error::new("Pull application and failure notification both failed");
        let _ = Reflect::set(&combined, &"cause".into(), &error);
        let _ = Reflect::set(&combined, &"notificationError".into(), &notification);
        combined.into()
    }
    fn invalidate(&self) { self.invalidate() }
    fn queued(&self) -> Result<(), JsValue> { self.queued() }
);

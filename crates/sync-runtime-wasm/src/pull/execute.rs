use super::{decode, encode};
use js_sys::{Error, Function, Reflect};
use sync_runtime::{
    pull::{Apply, Conflict, ExpectedFile, FileEvent, Remote, Row},
    store::{EntryRow, Mutation, Op, Query, RemoteRow},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    pub(super) type Io;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &Io) -> crate::store::Tables;
    #[wasm_bindgen(method, catch)]
    async fn preserve(this: &Io, id: &str) -> Result<crate::recovery::Preservation, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn destination(this: &Io, id: &str) -> Result<JsValue, JsValue>;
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
}

methods!(Apply {
    hidden(path: &str) -> bool;
    hash(path: &str) -> Option<String>;
    remove(path: &str) -> bool;
    move_file => moveFile(from: &str, to: &str) -> ();
    only_child => onlyChild(path: &str) -> bool;
    respell(from: &str, to: &str) -> ();
    install(id: &str) -> ();
    journal(id: &str, expected: Option<&str>, pending: Option<&str>, local_path: Option<&str>, text: bool) -> ();
    replace(id: &str, local: bool) -> ();
    commit_merge => commitMerge(id: &str) -> ();
    conflict_copy => conflictCopy(path: &str) -> ();
    cleanup(id: &str) -> ();
}
    type Error = JsValue;
    type Remote = RemoteRow;
    type Local = Row;
    type Dirty = Mutation;
    type Suppression = Function;
    async fn preserve(&self, id: &str) -> Result<bool, JsValue> {
        self.preserve(id).await?.run().await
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

    fn destination(&self, id: &str) -> Result<ExpectedFile, JsValue> { decode(self.destination(id)?) }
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

use super::{decode, encode};
use js_sys::{Error, Function, Reflect};
use sync_runtime::pull::{Apply, Conflict, ExpectedFile, FileEvent, Remote, Row};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    pub(super) type Io;
    #[wasm_bindgen(method, catch)]
    async fn remote(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn local(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn dirty(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=saveRemote)]
    async fn save_remote(this: &Io, row: &JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name=restoreLocal)]
    async fn restore_local(this: &Io, row: &JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name=restoreDirty)]
    async fn restore_dirty(this: &Io, row: &JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name=releaseRemotePath)]
    async fn release_remote_path(this: &Io, row: &JsValue) -> Result<(), JsValue>;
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

fn row(value: JsValue) -> Option<JsValue> {
    (!value.is_null() && !value.is_undefined()).then_some(value)
}

methods!(Apply {
    clear_remote => clearRemote(id: &str) -> ();
    clear_local => clearLocal(id: &str) -> ();
    clear_dirty => clearDirty(id: &str) -> ();
    delete_entry => deleteEntry(id: &str) -> ();
    upsert(row: &Row, local_path: Option<&str>) -> ();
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
    type Remote = JsValue;
    type Local = JsValue;
    type Dirty = JsValue;
    type Suppression = Function;
    async fn preserve(&self, id: &str) -> Result<bool, JsValue> {
        self.preserve(id).await?.run().await
    }


    async fn remote(&self, id: &str) -> Result<Option<JsValue>, JsValue> { Ok(row(self.remote(id).await?)) }
    async fn local(&self, id: &str) -> Result<Option<JsValue>, JsValue> { Ok(row(self.local(id).await?)) }
    async fn dirty(&self, id: &str) -> Result<Option<JsValue>, JsValue> { Ok(row(self.dirty(id).await?)) }
    async fn restore_remote(&self, row: &JsValue) -> Result<(), JsValue> { self.save_remote(row).await }
    async fn restore_local(&self, row: &JsValue) -> Result<(), JsValue> { self.restore_local(row).await }
    async fn restore_dirty(&self, row: &JsValue) -> Result<(), JsValue> { self.restore_dirty(row).await }
    fn local_path(&self, row: &JsValue) -> Result<Option<String>, JsValue> {
        Ok(Reflect::get(row, &"path".into())?.as_string())
    }
    fn mutation_id(&self, row: &JsValue) -> Result<String, JsValue> {
        Reflect::get(row, &"mutationId".into())?.as_string().ok_or_else(|| Error::new("Missing mutation ID").into())
    }
    async fn save_remote(&self, row: &Remote) -> Result<(), JsValue> { self.save_remote(&encode(row)?).await }
    async fn release_remote_path(&self, row: &JsValue) -> Result<(), JsValue> { self.release_remote_path(row).await }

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

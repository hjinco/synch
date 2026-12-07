use crate::local::{Io, decode, encode};
use sync_runtime::{mutation::Update, recovery::*};
use wasm_bindgen::prelude::*;

methods!(JournalWrite {
    journal_excluded => excluded(path: &str) -> bool;
    save_remote => saveRemote() -> ();
    save_update => saveUpdate(update: Update) -> ();
    installed(path: &str) -> ();
    notify() -> ();
});

methods!(DownloadIo {
    disk(path: &str) -> Option<String>;
    moved() -> bool;
    other_owner => otherOwner(path: &str) -> bool;
    repair(path: &str, restore: bool, write: Write) -> bool;
    cache() -> ();
    clear() -> ();
});

methods!(MergeIo {
    source(path: &str) -> Option<String>;
    copy() -> bool;
    repair_merge => repairMerge(check: bool) -> bool;
    mark_installed => markInstalled() -> ();
    commit_merge => commitMerge() -> ();
});

#[wasm_bindgen(typescript_custom_section)]
const RECOVERY: &str = r#"
export function replayDownload(io: import('./recovery-ports').DownloadIO, base: import('../store/records').RemoteSyncEntryRow, snapshot: import('./recovery-ports').Snapshot): Promise<boolean>;
export function replayMerge(io: import('./recovery-ports').MergeIO, base: import('../store/records').RemoteSyncEntryRow, snapshot: import('./recovery-ports').Snapshot): Promise<boolean>;
export function preserveMerge(io: import('./recovery-ports').MergeIO, base: import('../store/records').RemoteSyncEntryRow, path: string, hash: string): Promise<boolean>;
"#;
#[wasm_bindgen(js_name=replayDownload,skip_typescript)]
pub async fn download(io: Io, base: JsValue, snapshot: JsValue) -> Result<bool, JsValue> {
    replay_download(&io, &decode(base)?, decode(snapshot)?).await
}
#[wasm_bindgen(js_name=replayMerge,skip_typescript)]
pub async fn merge(io: Io, base: JsValue, snapshot: JsValue) -> Result<bool, JsValue> {
    replay_merge(&io, &decode(base)?, decode(snapshot)?).await
}
#[wasm_bindgen(js_name=preserveMerge,skip_typescript)]
pub async fn keep(io: Io, base: JsValue, path: String, hash: String) -> Result<bool, JsValue> {
    preserve(&io, &decode(base)?, &path, &hash).await
}

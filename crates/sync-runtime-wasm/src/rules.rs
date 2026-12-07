use sync_runtime::rules as core;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = selectPath)]
pub fn select_path(path: &str, rules: &str, deleted: bool) -> Result<String, JsError> {
    super::plan(rules, |r: core::PathRules| r.select(path, deleted))
}

#[wasm_bindgen(js_name = shouldSyncPath)]
pub fn should_sync_path(path: &str, rules: &str, dir: &str) -> Result<bool, JsError> {
    Ok(serde_json::from_str::<core::FileRules>(rules)?.includes(path, dir))
}

#[wasm_bindgen(js_name = shouldSyncVaultConfigPath)]
pub fn should_sync_config(path: &str, rules: &str, dir: &str) -> Result<bool, JsError> {
    Ok(serde_json::from_str::<core::ConfigRules>(rules)?.includes(path, dir))
}

#[wasm_bindgen(js_name = classifySyncPath)]
pub fn classify(path: &str, dir: &str) -> String {
    match core::classify(path, dir) {
        core::PathClass::Normal => "normal",
        core::PathClass::ReservedNeverSync => "reserved-never-sync",
        core::PathClass::ReservedConfigManaged => "reserved-config-managed",
    }
    .into()
}

#[wasm_bindgen(js_name = isForbiddenVaultPath)]
pub fn forbidden(path: &str, dir: &str) -> bool {
    core::forbidden(path, dir)
}

#[wasm_bindgen(js_name = normalizeVaultPath)]
pub fn normalize(path: &str) -> String {
    core::normalize(path).into()
}

#[wasm_bindgen(js_name = isPortableVaultPath)]
pub fn portable(path: &str) -> bool {
    core::portable(path)
}

#[wasm_bindgen(js_name = pathHasHiddenSegment)]
pub fn hidden(path: &str) -> bool {
    core::hidden(path)
}

#[wasm_bindgen(js_name = isPathUnderFolders)]
pub fn under(path: &str, folders: &str) -> Result<bool, JsError> {
    Ok(core::under(
        path,
        &serde_json::from_str::<Vec<String>>(folders)?,
    ))
}

#[wasm_bindgen(js_name = normalizeFolders)]
pub fn folders(entries: &str, hidden: bool, dir: &str) -> Result<String, JsError> {
    super::plan(entries, |paths: Vec<String>| {
        core::normalize_folders(&paths, hidden, dir)
    })
}

#[wasm_bindgen(js_name = pruneFolders)]
pub fn prune(entries: &str) -> Result<String, JsError> {
    super::plan(entries, core::prune)
}

#[wasm_bindgen(js_name = isImagePath)]
pub fn image(path: &str) -> bool {
    core::image(path)
}

#[wasm_bindgen(js_name = getConflictOriginalPath)]
pub fn original(path: &str) -> Option<String> {
    core::conflict_original(path)
}

#[wasm_bindgen(js_name = isAutoMergeTextPath)]
pub fn auto_merge(path: &str) -> bool {
    core::auto_merge(path)
}

#[wasm_bindgen(js_name = normalizeConflictPolicy)]
pub fn conflict_policy(value: &str) -> String {
    use sync_runtime::conflict::Policy;
    match core::conflict_policy(value) {
        Policy::PreferRemote => "prefer-remote",
        Policy::ConflictCopy => "conflict-copy",
    }
    .into()
}

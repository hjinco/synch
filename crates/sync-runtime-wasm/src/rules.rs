use js_sys::{Array, JsString, Object};
use std::{cell::RefCell, rc::Rc};
use sync_runtime::operations::FileSelection;
use sync_runtime::{application::SessionFiles, operations::FileOperation, rules as core};
use wasm_bindgen::prelude::*;

use crate::{
    local::{decode, encode},
    scheduler::Run,
};
pub(crate) type Policy = FileOperation<Run>;

// Keep the previous JSON string on the host. JS string equality checks its
// value without copying unchanged settings into Wasm for every path.
#[derive(Default)]
pub(crate) struct RuleCache(RefCell<Option<(JsValue, Rc<FileSelection>)>>);

impl RuleCache {
    pub(crate) fn get(&self, key: JsValue) -> Result<Rc<FileSelection>, JsValue> {
        if let Some((previous, rules)) = self.0.borrow().as_ref()
            && previous == &key
        {
            return Ok(rules.clone());
        }
        let invalid = || js_sys::Error::new("Invalid path rules");
        let json = key.as_string().ok_or_else(invalid)?;
        let rules = Rc::new(FileSelection::new(
            serde_json::from_str(&json).map_err(|_| invalid())?,
        ));
        self.0.replace(Some((key, rules.clone())));
        Ok(rules)
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, getter, js_name=resolvePath)]
    fn resolver(this: &crate::connection::Io) -> Option<js_sys::Function>;
}

impl SessionFiles for Run {
    type Resolver = js_sys::Function;

    fn resolver(&self) -> Option<Self::Resolver> {
        self.io.resolver()
    }

    async fn resolve(resolve: Self::Resolver, name: &str) -> Result<String, JsValue> {
        let result = resolve.call1(&JsValue::UNDEFINED, &name.into())?;
        let stored =
            wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&result)).await?;
        path(
            &stored
                .dyn_into::<JsString>()
                .map_err(|_| js_sys::Error::new("Invalid resolved path"))?,
        )
    }
}

// wasm-bindgen replaces unpaired UTF-16 surrogates with U+FFFD. Never let
// that conversion redirect a vault operation to a different file.
pub(crate) fn path(value: &JsString) -> Result<String, JsValue> {
    if !value.is_valid_utf16() {
        return Err(js_sys::Error::new("Invalid Unicode in vault path").into());
    }
    Ok(value.into())
}

fn config_dir(dir: Option<JsString>) -> Result<String, JsValue> {
    dir.as_ref()
        .map(path)
        .transpose()
        .map(Option::unwrap_or_default)
}

#[wasm_bindgen(js_name = shouldSyncPath)]
pub fn should_sync_path(
    path: &JsString,
    #[wasm_bindgen(unchecked_param_type = "import('../rules/types').SyncFileRules")] rules: JsValue,
    dir: Option<JsString>,
) -> Result<bool, JsValue> {
    Ok(decode::<core::FileRules>(rules)?.includes(&self::path(path)?, &config_dir(dir)?))
}

// Preserve the vault adapter's initial normalization, including whitespace
// exposed by trimming leading and trailing slashes.
fn syncable_vault_path(name: &str, rules: &core::FileRules, dir: &str) -> bool {
    let normalized = core::normalize(name);
    !normalized.is_empty() && rules.includes(normalized, dir)
}

#[wasm_bindgen(js_name = isSyncableVaultPath)]
pub fn is_syncable_vault_path(
    name: &JsString,
    #[wasm_bindgen(unchecked_param_type = "import('../rules/types').SyncFileRules")] rules: JsValue,
    dir: &JsString,
) -> Result<bool, JsValue> {
    Ok(syncable_vault_path(
        &path(name)?,
        &decode(rules)?,
        &path(dir)?,
    ))
}

// JSON.stringify escapes unpaired UTF-16 units so serde rejects them before
// any path is selected or paired with another file.
fn vault_paths(paths: JsValue) -> Result<Vec<String>, JsValue> {
    decode(paths).map_err(|_| js_sys::Error::new("Invalid Unicode in vault path").into())
}

fn filter_paths(paths: JsValue, include: impl Fn(&str) -> bool) -> Result<Vec<u8>, JsValue> {
    Ok(vault_paths(paths)?
        .iter()
        .map(|name| u8::from(include(name)))
        .collect())
}

/// One byte per vault path, in listing order.
#[wasm_bindgen(js_name = filterSyncPaths)]
pub fn filter_sync_paths(
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] paths: JsValue,
    #[wasm_bindgen(unchecked_param_type = "import('../rules/types').SyncFileRules")] rules: JsValue,
    dir: &JsString,
) -> Result<Vec<u8>, JsValue> {
    let rules: core::FileRules = decode(rules)?;
    let dir = path(dir)?;
    filter_paths(paths, |name| syncable_vault_path(name, &rules, &dir))
}

#[wasm_bindgen(js_name = filterVaultConfigPaths)]
pub fn filter_vault_config_paths(
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] paths: JsValue,
    #[wasm_bindgen(unchecked_param_type = "import('../rules/types').VaultConfigSyncRules")]
    rules: JsValue,
    dir: &JsString,
) -> Result<Vec<u8>, JsValue> {
    let rules: core::ConfigRules = decode(rules)?;
    let dir = path(dir)?;
    filter_paths(paths, |name| rules.includes(name, &dir))
}

#[wasm_bindgen(js_name = filterVaultConfigFolders)]
pub fn filter_vault_config_folders(
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] paths: JsValue,
    #[wasm_bindgen(unchecked_param_type = "import('../rules/types').VaultConfigSyncRules")]
    rules: JsValue,
    dir: &JsString,
) -> Result<Vec<u8>, JsValue> {
    let rules: core::ConfigRules = decode(rules)?;
    let dir = path(dir)?;
    filter_paths(paths, |name| rules.may_contain_files(name, &dir))
}

#[wasm_bindgen(js_name = shouldSyncVaultConfigPath)]
pub fn should_sync_config(
    path: &JsString,
    #[wasm_bindgen(unchecked_param_type = "import('../rules/types').VaultConfigSyncRules")]
    rules: JsValue,
    dir: &JsString,
) -> Result<bool, JsValue> {
    Ok(decode::<core::ConfigRules>(rules)?.includes(&self::path(path)?, &self::path(dir)?))
}

#[wasm_bindgen(js_name = isReservedSyncPath)]
pub fn reserved(path: &JsString, dir: Option<JsString>) -> Result<bool, JsValue> {
    Ok(core::classify(&self::path(path)?, &config_dir(dir)?) != core::PathClass::Normal)
}

#[wasm_bindgen(js_name = isForbiddenVaultPath)]
pub fn forbidden(path: &JsString, dir: &JsString) -> Result<bool, JsValue> {
    Ok(core::forbidden(&self::path(path)?, &self::path(dir)?))
}

#[wasm_bindgen(js_name = isPortableVaultPath)]
pub fn portable(path: &JsString) -> Result<bool, JsValue> {
    Ok(core::portable(&self::path(path)?))
}

#[wasm_bindgen(js_name = vaultPathAliasKey)]
pub fn alias_key(path: &JsString) -> Result<String, JsValue> {
    Ok(core::path_alias_key(&self::path(path)?))
}

#[wasm_bindgen(js_name = normalizeVaultPath)]
pub fn normalize(path: &JsString) -> Result<String, JsValue> {
    Ok(core::normalize(&self::path(path)?).into())
}

// Read only recognized properties. Serializing the whole settings object would
// invoke unrelated getters and lose invalid UTF-16 before path validation.
fn property(value: &JsValue, key: &str) -> Result<JsValue, JsValue> {
    if !value.is_object() {
        return Ok(JsValue::UNDEFINED);
    }
    js_sys::Reflect::get(value, &key.into())
}
fn flag(value: &JsValue, key: &str) -> Result<Option<bool>, JsValue> {
    if Array::is_array(value) {
        return Ok(None);
    }
    Ok(property(value, key)?.as_bool())
}
fn folders(entries: JsValue) -> Result<Vec<String>, JsValue> {
    let Ok(entries) = entries.dyn_into::<Array>() else {
        return Ok(vec![]);
    };
    entries
        .iter()
        .filter_map(|entry| entry.dyn_into::<JsString>().ok())
        .map(|entry| path(&entry))
        .collect()
}

#[wasm_bindgen(js_name=normalizeSyncFileRules,unchecked_return_type="import('../rules/types').SyncFileRules")]
pub fn normalize_file_rules(
    #[wasm_bindgen(unchecked_param_type = "unknown")] value: JsValue,
    dir: Option<JsString>,
) -> Result<JsValue, JsValue> {
    let (locales, options) = (Array::new(), Object::new());
    let rules = core::FileRules::from_settings(
        |key| flag(&value, key),
        &folders(property(&value, "excludedFolders")?)?,
        &folders(property(&value, "includedHiddenFolders")?)?,
        &folders(property(&value, "excludedPatterns")?)?,
        &config_dir(dir)?,
        |a, b| {
            JsString::from(a)
                .locale_compare(b, &locales, &options)
                .cmp(&0)
        },
    )?;
    crate::local::encode(&rules)
}

#[wasm_bindgen(js_name = validateGlobPattern, unchecked_return_type = "string | null")]
pub fn validate_glob_pattern(pattern: &JsString) -> Result<JsValue, JsValue> {
    match core::validate_pattern(&path(pattern)?) {
        Ok(_) => Ok(JsValue::NULL),
        Err(error) => Ok(JsValue::from_str(error.message())),
    }
}

#[wasm_bindgen(js_name = matchExcludedPatterns)]
pub fn match_excluded_patterns(
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] paths: JsValue,
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] patterns: JsValue,
) -> Result<Vec<u8>, JsValue> {
    let paths = vault_paths(paths)?;
    let raw_patterns = vault_paths(patterns)?;
    let normalized_patterns = core::normalize_patterns(&raw_patterns);
    Ok(paths
        .iter()
        .map(|name| {
            let normalized = core::normalize(name);
            u8::from(
                !normalized.is_empty()
                    && normalized_patterns
                        .iter()
                        .any(|pattern| core::matches_pattern(normalized, pattern)),
            )
        })
        .collect())
}

#[wasm_bindgen(js_name=normalizeVaultConfigSyncRules,unchecked_return_type="import('../rules/types').VaultConfigSyncRules")]
pub fn normalize_config_rules(
    #[wasm_bindgen(unchecked_param_type = "unknown")] value: JsValue,
) -> Result<JsValue, JsValue> {
    crate::local::encode(&core::ConfigRules::from_settings(|key| flag(&value, key))?)
}

#[wasm_bindgen(js_name = isImagePath)]
pub fn image(path: &JsString) -> Result<bool, JsValue> {
    Ok(core::image(&self::path(path)?))
}

#[wasm_bindgen(js_name = getConflictOriginalPath, unchecked_return_type = "string | null")]
pub fn original(path: &JsString) -> Result<JsValue, JsValue> {
    Ok(core::conflict_original(&self::path(path)?).map_or(JsValue::NULL, Into::into))
}

/// Return only conflict copies, keeping their position in the input batch.
#[wasm_bindgen(js_name = findConflictPaths, unchecked_return_type = "Array<[index: number, originalPath: string]>")]
pub fn find_conflict_paths(
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] paths: JsValue,
) -> Result<JsValue, JsValue> {
    let paths = vault_paths(paths)?;
    let copies: Vec<_> = paths
        .iter()
        .enumerate()
        .filter_map(|(index, path)| {
            let original = core::conflict_original(path)?;
            (!original.is_empty()).then_some((index, original))
        })
        .collect();
    encode(&copies)
}

#[wasm_bindgen(
    js_name = normalizeSyncConflictPolicy,
    unchecked_return_type = "import('../rules/types').SyncConflictPolicy"
)]
pub fn conflict_policy(#[wasm_bindgen(unchecked_param_type = "unknown")] value: JsValue) -> String {
    use sync_runtime::conflict::Policy;
    match sync_runtime::conflict::conflict_policy(&value.as_string().unwrap_or_default()) {
        Policy::PreferRemote => "prefer-remote",
        Policy::ConflictCopy => "conflict-copy",
    }
    .into()
}

struct Claims(Option<js_sys::Set>);

impl core::CopyClaims for Claims {
    fn claimed(&self, path: &str) -> bool {
        self.0.as_ref().is_some_and(|set| set.has(&path.into()))
    }
    fn claim(&self, path: String) {
        if let Some(set) = &self.0 {
            set.add(&path.into());
        }
    }
}

fn date(timestamp: f64) -> Result<js_sys::Date, JsValue> {
    let date = js_sys::Date::new(&timestamp.into());
    if date.get_time().is_nan() {
        return Err(JsError::new("Invalid conflict copy timestamp").into());
    }
    Ok(date)
}

pub(crate) fn utc_time(timestamp: f64) -> Result<core::LocalTime, JsValue> {
    let date = date(timestamp)?;
    Ok(core::LocalTime {
        year: date.get_utc_full_year(),
        month: date.get_utc_month() + 1,
        day: date.get_utc_date(),
        hour: date.get_utc_hours(),
        minute: date.get_utc_minutes(),
        second: date.get_utc_seconds(),
    })
}

/// Wasm has no time zone database. Convert through the host's `Date`.
pub(crate) fn local_time(timestamp: f64) -> Result<core::LocalTime, JsValue> {
    let date = date(timestamp)?;
    Ok(core::LocalTime {
        year: date.get_full_year(),
        month: date.get_month() + 1,
        day: date.get_date(),
        hour: date.get_hours(),
        minute: date.get_minutes(),
        second: date.get_seconds(),
    })
}

/// Names a conflict copy beside `path` using the host's local time. `taken`
/// reports whether a candidate is unavailable and may claim it on disk.
#[wasm_bindgen(js_name = availableConflictCopyPath)]
pub async fn available_conflict_copy(
    path: String,
    timestamp: f64,
    #[wasm_bindgen(unchecked_param_type = "(path: string) => Promise<boolean> | boolean")]
    taken: js_sys::Function,
    #[wasm_bindgen(unchecked_param_type = "Set<string> | undefined")] reserved: Option<js_sys::Set>,
) -> Result<String, JsValue> {
    core::available_conflict_copy(
        &path,
        local_time(timestamp)?,
        &Claims(reserved),
        async |candidate: &str| {
            let result = taken.call1(&JsValue::UNDEFINED, &candidate.into())?;
            let value =
                wasm_bindgen_futures::JsFuture::from(js_sys::Promise::resolve(&result)).await?;
            Ok(value.is_truthy())
        },
    )
    .await
}

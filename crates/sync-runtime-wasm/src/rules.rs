use js_sys::{Array, JsString, Object};
use sync_runtime::{
    operations::{FileHost, FileOperation, Operations},
    rules as core,
};
use wasm_bindgen::prelude::*;

use crate::{local::decode, scheduler::Run};
pub(crate) type Policy = FileOperation<Run>;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, getter, js_name=resolvePath)]
    fn resolver(this: &crate::connection::Io) -> Option<js_sys::Function>;
}

pub(crate) fn fold(path: &str) -> String {
    JsString::from(path).normalize("NFC").to_lower_case().into()
}

impl FileHost for Run {
    type Resolver = js_sys::Function;

    fn operations(&self) -> &Operations {
        &self.engine.core
    }

    fn fold(path: &str) -> String {
        fold(path)
    }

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

#[wasm_bindgen(js_name = shouldSyncPath)]
pub fn should_sync_path(
    path: &JsString,
    #[wasm_bindgen(unchecked_param_type = "import('./rules/types').SyncFileRules")] rules: JsValue,
    dir: &JsString,
) -> Result<bool, JsValue> {
    Ok(decode::<core::FileRules>(rules)?.includes(&self::path(path)?, &self::path(dir)?))
}

#[wasm_bindgen(js_name = shouldSyncVaultConfigPath)]
pub fn should_sync_config(
    path: &JsString,
    #[wasm_bindgen(unchecked_param_type = "import('./rules/types').VaultConfigSyncRules")]
    rules: JsValue,
    dir: &JsString,
) -> Result<bool, JsValue> {
    Ok(decode::<core::ConfigRules>(rules)?.includes(&self::path(path)?, &self::path(dir)?))
}

#[wasm_bindgen(
    js_name = classifySyncPath,
    unchecked_return_type = "'normal' | 'reserved-never-sync' | 'reserved-config-managed'"
)]
pub fn classify(path: &JsString, dir: &JsString) -> Result<String, JsValue> {
    Ok(
        match core::classify(&self::path(path)?, &self::path(dir)?) {
            core::PathClass::Normal => "normal",
            core::PathClass::ReservedNeverSync => "reserved-never-sync",
            core::PathClass::ReservedConfigManaged => "reserved-config-managed",
        }
        .into(),
    )
}

#[wasm_bindgen(js_name = isForbiddenVaultPath)]
pub fn forbidden(path: &JsString, dir: &JsString) -> Result<bool, JsValue> {
    Ok(core::forbidden(&self::path(path)?, &self::path(dir)?))
}

#[wasm_bindgen(js_name = normalizeVaultPath)]
pub fn normalize(path: &JsString) -> Result<String, JsValue> {
    Ok(core::normalize(&self::path(path)?).into())
}

#[wasm_bindgen(js_name = pathHasHiddenSegment)]
pub fn hidden(path: &JsString) -> Result<bool, JsValue> {
    Ok(core::hidden(&self::path(path)?))
}

#[wasm_bindgen(js_name = isPathUnderFolders)]
pub fn under(
    path: &JsString,
    #[wasm_bindgen(unchecked_param_type = "readonly string[]")] folders: Vec<JsString>,
) -> Result<bool, JsValue> {
    let folders = folders
        .iter()
        .map(self::path)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(core::under(&self::path(path)?, &folders))
}

/// Keeps distinct folders of the requested kind in the host locale's order,
/// dropping any folder under another.
#[wasm_bindgen(js_name = normalizeFolders)]
pub fn folders(
    #[wasm_bindgen(unchecked_param_type = "unknown")] entries: JsValue,
    hidden: bool,
    dir: &JsString,
) -> Result<Vec<String>, JsValue> {
    let entries: Vec<String> = match entries.dyn_into::<Array>() {
        Ok(entries) => entries
            .iter()
            .filter_map(|entry| entry.dyn_into::<JsString>().ok())
            .map(|entry| self::path(&entry))
            .collect::<Result<_, _>>()?,
        Err(_) => Vec::new(),
    };
    let mut paths = core::normalize_folders(&entries, hidden, &self::path(dir)?);
    let (locales, options) = (Array::new(), Object::new());
    paths.sort_by(|a, b| {
        JsString::from(a.as_str())
            .locale_compare(b, &locales, &options)
            .cmp(&0)
    });
    Ok(core::prune(paths))
}

#[wasm_bindgen(js_name = isImagePath)]
pub fn image(path: &JsString) -> Result<bool, JsValue> {
    Ok(core::image(&self::path(path)?))
}

#[wasm_bindgen(js_name = getConflictOriginalPath, unchecked_return_type = "string | null")]
pub fn original(path: &JsString) -> Result<JsValue, JsValue> {
    Ok(core::conflict_original(&self::path(path)?).map_or(JsValue::NULL, Into::into))
}

#[wasm_bindgen(
    js_name = normalizeSyncConflictPolicy,
    unchecked_return_type = "import('./rules/types').SyncConflictPolicy"
)]
pub fn conflict_policy(#[wasm_bindgen(unchecked_param_type = "unknown")] value: JsValue) -> String {
    use sync_runtime::conflict::Policy;
    match core::conflict_policy(&value.as_string().unwrap_or_default()) {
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

/// Wasm has no time zone database. Convert through the host's `Date`.
pub(crate) fn local_time(timestamp: f64) -> Result<core::LocalTime, JsValue> {
    let date = js_sys::Date::new(&timestamp.into());
    if date.get_time().is_nan() {
        return Err(JsError::new("Invalid conflict copy timestamp").into());
    }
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

use crate::local::encode;
use js_sys::JsString;
use sync_resources::transfer::Direction;
use sync_runtime::transport;
use wasm_bindgen::prelude::*;

// Reject malformed identifiers before wasm-bindgen can replace them with U+FFFD.
fn identifier(value: &JsString) -> Result<String, JsValue> {
    if !value.is_valid_utf16() {
        return Err(js_sys::UriError::new("URI malformed").into());
    }
    Ok(value.into())
}

#[wasm_bindgen(js_name = socketDefaults, unchecked_return_type = "import('../transport/realtime/protocol').SyncRealtimeClientOptions & { protocol: string, authPrefix: string }")]
pub fn socket_defaults() -> Result<JsValue, JsValue> {
    encode(&transport::SOCKET)
}

// Global handshake floor, independent of the self-hosted notice.
#[wasm_bindgen(js_name = minimumApiVersion)]
pub fn minimum_api_version() -> Option<String> {
    sync_runtime::realtime::MIN_SUPPORTED_API_VERSION.map(str::to_owned)
}

#[wasm_bindgen(js_name = serverUpgradeDeadline)]
pub fn server_upgrade_deadline() -> Option<String> {
    Some(
        sync_runtime::realtime::rollout()?
            .self_hosted_grace?
            .deadline(),
    )
}

// The same hostname classifier drives settings and both realtime clients.
#[wasm_bindgen(js_name = isManagedSyncHost)]
pub fn is_managed_sync_host(hostname: &str) -> bool {
    use sync_runtime::realtime::Deployment;
    Deployment::from_hostname(Some(hostname)) == Deployment::Managed
}

#[wasm_bindgen(js_name = socketUrl)]
pub fn socket_url(base: &JsString, vault: &JsString) -> Result<String, JsValue> {
    transport::socket_url(&identifier(base)?, &identifier(vault)?)
        .map_err(|msg| js_sys::Error::new(msg).into())
}

#[wasm_bindgen(js_name = blobPath)]
pub fn blob_path(vault: &JsString, blob: &JsString) -> Result<String, JsValue> {
    Ok(transport::v2::blob_path(
        &identifier(vault)?,
        &identifier(blob)?,
    ))
}

#[wasm_bindgen(js_name = blobError, unchecked_return_type = "{ code: string, message: string }")]
pub fn blob_error(
    #[wasm_bindgen(
        unchecked_param_type = "import('../diagnostics/types').SyncDiagnosticFileDirection"
    )]
    direction: &str,
    status: &str,
    error: Option<String>,
    message: Option<String>,
) -> Result<JsValue, JsValue> {
    let direction = match direction {
        "upload" => Direction::Upload,
        "download" => Direction::Download,
        _ => return Err(js_sys::TypeError::new("Invalid blob transfer direction").into()),
    };
    encode(&transport::v2::blob_error(
        direction,
        status,
        error.as_deref(),
        message.as_deref(),
    ))
}

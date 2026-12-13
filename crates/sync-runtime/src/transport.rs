//! Wire conventions shared by native and JavaScript transports.
use crate::transfer::Direction;
use serde::Serialize;
use std::fmt::Write;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SocketDefaults {
    pub protocol: &'static str,
    pub auth_prefix: &'static str,
    pub request_timeout_ms: u32,
    pub heartbeat_interval_ms: u32,
    pub heartbeat_timeout_ms: u32,
}

pub const SOCKET: SocketDefaults = SocketDefaults {
    protocol: "synch.v1",
    auth_prefix: "synch.auth.",
    request_timeout_ms: 15_000,
    heartbeat_interval_ms: 30_000,
    heartbeat_timeout_ms: 10_000,
};

// Match encodeURIComponent on each identifier, including its unescaped punctuation.
fn segment(id: &str) -> String {
    let mut out = String::with_capacity(id.len());
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            write!(out, "%{byte:02X}").unwrap();
        }
    }
    out
}

pub fn socket_url(base: &str, vault: &str) -> Result<String, &'static str> {
    let base = base.trim_end_matches('/');
    let (scheme, host) = if let Some(host) = base.strip_prefix("https://") {
        ("wss", host)
    } else if let Some(host) = base.strip_prefix("http://") {
        ("ws", host)
    } else {
        return Err("API base URL must use http:// or https:// for sync websocket connections.");
    };
    Ok(format!(
        "{scheme}://{host}/v1/vaults/{}/socket",
        segment(vault)
    ))
}

pub fn blob_path(vault: &str, blob: &str) -> String {
    format!("/v1/vaults/{}/blobs/{}", segment(vault), segment(blob))
}

#[derive(Serialize, Debug, PartialEq)]
pub struct BlobError {
    pub code: String,
    pub message: String,
}

pub fn blob_error(
    direction: Direction,
    status: impl std::fmt::Display,
    error: Option<&str>,
    message: Option<&str>,
) -> BlobError {
    let code = crate::trim_js(error.unwrap_or_default()).to_owned();
    let message = message
        .into_iter()
        .chain(error)
        .find(|text| !crate::trim_js(text).is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("blob {} failed with status {status}", direction.as_str()));
    BlobError { code, message }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_encode_each_identifier_once() {
        assert_eq!(
            socket_url("https://example/api///", "a/b").unwrap(),
            "wss://example/api/v1/vaults/a%2Fb/socket"
        );
        assert_eq!(
            socket_url("http://localhost:8787", "한").unwrap(),
            "ws://localhost:8787/v1/vaults/%ED%95%9C/socket"
        );
        for invalid in ["ws://host", "HTTPS://host", "http://", "https:////"] {
            assert!(socket_url(invalid, "v").is_err());
        }
        assert_eq!(
            blob_path("v/?#%", " !~*'()-_.+"),
            "/v1/vaults/v%2F%3F%23%25/blobs/%20!~*'()-_.%2B"
        );
    }

    #[test]
    fn trim_codes_but_preserve_message_text_and_fallback_order() {
        let e = blob_error(
            Direction::Download,
            503,
            Some("\u{feff}sync_paused "),
            Some(" paused "),
        );
        assert_eq!(e.code, "sync_paused");
        assert_eq!(e.message, " paused ");
        assert_eq!(
            blob_error(Direction::Upload, 409, Some(" duplicate "), Some("\n")).message,
            " duplicate "
        );
        assert_eq!(
            blob_error(Direction::Download, 500, None, None).message,
            "blob download failed with status 500"
        );
        assert_eq!(blob_error(Direction::Upload, 400, Some(" "), None).code, "");
    }
}

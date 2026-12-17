//! Wire conventions shared by native and JavaScript transports.
pub mod v2;

use crate::realtime::SyncProtocol;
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

/// Owned while queued. The content reference alone cannot select a route:
/// a legacy envelope can also be downloaded over a newer protocol.
#[derive(Debug, PartialEq, Eq)]
pub enum DownloadRequest {
    V2Blob { vault: String, id: String },
}

impl DownloadRequest {
    pub(crate) fn new(protocol: SyncProtocol, vault: &str, id: &str) -> Self {
        match protocol {
            SyncProtocol::V2 => Self::V2Blob {
                vault: vault.into(),
                id: id.into(),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_url_checks_scheme_and_encodes_the_vault_once() {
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
    }
}

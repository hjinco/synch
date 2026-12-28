//! HTTP wire format for the v2 whole-file endpoint.
mod upload;
pub use upload::{UploadFailure, Uploaded, classify_upload};

use super::segment;
use serde::Serialize;
use sync_platform::trim_js;
use sync_resources::transfer::Direction;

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
    let code = trim_js(error.unwrap_or_default()).to_owned();
    let message = message
        .into_iter()
        .chain(error)
        .find(|text| !trim_js(text).is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("blob {} failed with status {status}", direction.as_str()));
    BlobError { code, message }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blob_path_encodes_both_identifiers_once() {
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

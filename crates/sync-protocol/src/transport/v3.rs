//! V3 HTTP operations. Only the small request description crosses
//! the JSON bridge. Ciphertext stays in the caller's native buffer.
pub mod batch;
mod download;
mod whole;
pub use whole::Whole;
mod upload;
pub use download::{Read, direct};
pub use upload::{Child, Intent, MemberKind, ObjectKind, Root, Upload};

use crate::realtime::{NegotiatedSession, SyncProtocol};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use sync_content::v3::{Id, MAX_BLOCK, OVERHEAD};
use sync_platform::Bytes;
use sync_resources::memory::Hold;

type Result<T, E = &'static str> = std::result::Result<T, E>;

/// The public fields of a live list_entry_states revision. Legacy projections
/// may also be present, but never select the decoder or object route.
#[derive(serde::Deserialize)]
#[cfg_attr(feature = "test-support", derive(Serialize))]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    pub entry_id: Id,
    pub revision: u64,
    pub deleted: bool,
    pub content_ref: sync_content::ContentRef<Id>,
    pub root_cipher_bytes: u64,
    pub encrypted_metadata: String,
    pub updated_at: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    method: &'static str,
    path: String,
    headers: BTreeMap<&'static str, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    json: Option<String>,
    #[serde(skip)]
    upload: Option<usize>,
    #[serde(skip)]
    accepts_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    download_limit: Option<usize>,
}

impl Request {
    fn new(method: &'static str, path: String) -> Self {
        Self {
            method,
            path: format!("/v1/sync/{path}"),
            headers: BTreeMap::new(),
            json: None,
            upload: None,
            accepts_pending: false,
            download_limit: None,
        }
    }

    fn json(mut self, body: Value) -> Self {
        self.headers
            .insert("content-type", "application/json".into());
        self.json = Some(body.to_string());
        self
    }

    fn download(mut self, limit: usize) -> Result<Self> {
        if !(OVERHEAD..=MAX_BLOCK + OVERHEAD).contains(&limit) {
            return Err("Invalid buffered download bound");
        }
        self.download_limit = Some(limit);
        Ok(self)
    }

    pub fn method(&self) -> &str {
        self.method
    }
    pub fn path(&self) -> &str {
        &self.path
    }
    pub fn headers(&self) -> &BTreeMap<&'static str, String> {
        &self.headers
    }
    pub fn json_body(&self) -> Option<&str> {
        self.json.as_deref()
    }
    pub fn download_limit(&self) -> Option<usize> {
        self.download_limit
    }

    /// A single dispatch, including any credential refresh. Lost replies and
    /// open transfers belong to the journal, never a legacy HTTP fallback.
    pub async fn send<H: Host>(
        &self,
        host: &H,
        body: Option<&H::Bytes>,
        admit: impl Fn() -> Result<NegotiatedSession, H::Error> + 'static,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        self.send_held(host, body, Default::default(), admit).await
    }

    /// Dispatch with a memory hold that the host keeps until its I/O completes,
    /// even if the caller cancels the request.
    pub async fn send_held<H: Host>(
        &self,
        host: &H,
        body: Option<&H::Bytes>,
        hold: Hold,
        admit: impl Fn() -> Result<NegotiatedSession, H::Error> + 'static,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        if self.upload != body.map(Bytes::len) {
            return Err(H::invalid("Unexpected transfer body"));
        }
        let check = move || {
            if admit()?.protocol != SyncProtocol::V3 {
                return Err(H::invalid("Expected a v3 session"));
            }
            Ok(())
        };
        check()?;
        let (status, reply) = host.execute(self, body, hold, Box::new(check)).await?;
        let valid = match (status, &reply, self.download_limit) {
            (200, Reply::Ciphertext(bytes), Some(limit)) => {
                (OVERHEAD..=limit).contains(&bytes.len())
            }
            (204, Reply::Empty, None) => self.method == "DELETE",
            (200, Reply::Json(Value::Object(_)), None) => self.method != "DELETE",
            (202, Reply::Json(Value::Object(_)), None) => self.accepts_pending,
            _ => false,
        };
        valid
            .then_some(reply)
            .ok_or_else(|| H::invalid("Unexpected transfer response"))
    }
}

pub enum Reply<B> {
    Empty,
    Json(Value),
    Ciphertext(B),
}

#[allow(async_fn_in_trait)]
pub trait Host {
    type Error;
    type Bytes: Bytes;
    fn invalid(message: &'static str) -> Self::Error;
    /// Recheck after obtaining credentials, immediately before each attempt.
    async fn execute(
        &self,
        request: &Request,
        body: Option<&Self::Bytes>,
        hold: Hold,
        check: Box<dyn Fn() -> Result<(), Self::Error>>,
    ) -> Result<(u16, Reply<Self::Bytes>), Self::Error>;
}

// Only echo a canonical continuation for this exact transfer/root and parent.
// The root is implicit in the first request but explicit in its cursor.
fn page_query(
    path: &mut String,
    scope: Id,
    root: Id,
    parent: Option<Id>,
    after: Option<&str>,
) -> Result<()> {
    let mut append = |key: &str, value: &str| {
        path.push(if path.contains('?') { '&' } else { '?' });
        path.push_str(key);
        path.push('=');
        path.push_str(value);
    };
    if let Some(id) = parent {
        append("parentId", &id.to_string());
    }
    if let Some(cursor) = after {
        let batch = cursor
            .rsplit('.')
            .next()
            .and_then(|s| s.parse::<u32>().ok())
            .ok_or("Invalid transfer cursor")?;
        if cursor != format!("{scope}.{}.{batch}", parent.unwrap_or(root)) {
            return Err("Mismatched transfer cursor");
        }
        append("after", cursor);
    }
    Ok(())
}

#[cfg(test)]
mod tests;

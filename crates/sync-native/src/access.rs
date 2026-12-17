//! Bearer tokens are scoped to one server, remote vault and local replica.
//! Retry a 401 once and recheck the file operation after acquiring each token.
use crate::{Error, Result};
use reqwest::{Client, Method, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{cell::RefCell, rc::Rc, time::Duration};
use sync_runtime::transport;
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Token {
    token: Zeroizing<String>,
    expires_at: u64,
    vault_id: String,
    local_vault_id: String,
}
pub struct Access {
    pub vault: String,
    pub(crate) cli_version: Option<&'static str>,
    local: String,
    base: String,
    session: Zeroizing<String>,
    client: Client,
    token: RefCell<Option<Rc<Token>>>,
}
fn network(e: reqwest::Error) -> Error {
    Error::Connection(e.without_url().to_string())
}
async fn rejected(response: Response) -> Error {
    let status = response.status().as_u16();
    let body = response.json::<Value>().await.unwrap_or_default();
    let code = body["error"]
        .as_str()
        .unwrap_or("request_failed")
        .to_owned();
    let message = body["message"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| format!("Sync request failed (HTTP {status})"));
    Error::Remote {
        code,
        message,
        status: Some(status),
        realtime: false,
    }
}
impl Access {
    pub fn new(
        base: String,
        vault: String,
        local: String,
        session: Zeroizing<String>,
    ) -> Result<Self> {
        Ok(Self {
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(60))
                .build()
                .map_err(network)?,
            base,
            vault,
            local,
            session,
            cli_version: None,
            token: Default::default(),
        })
    }
    pub fn with_cli_version(mut self, version: &'static str) -> Self {
        self.cli_version = Some(version);
        self
    }
    pub async fn token(&self) -> Result<Zeroizing<String>> {
        let now = chrono::Utc::now().timestamp().max(0) as u64;
        if let Some(token) = self
            .token
            .borrow()
            .as_ref()
            .filter(|t| t.expires_at > now + 30)
        {
            return Ok(token.token.clone());
        }
        self.refresh_token().await
    }
    pub async fn refresh_token(&self) -> Result<Zeroizing<String>> {
        let response = self
            .client
            .post(format!("{}/v1/sync/token", self.base))
            .bearer_auth(self.session.as_str())
            .json(&json!({"vaultId":self.vault,"localVaultId":self.local}))
            .send()
            .await
            .map_err(network)?;
        if !response.status().is_success() {
            let error = rejected(response).await;
            if let Error::Remote {
                code,
                message,
                status,
                ..
            } = &error
                && !matches!(code.as_str(), "sharing_suspended" | "access_unavailable")
                && !sync_runtime::scheduler::errors::server_pause(Some(code), Some(message))
                && (matches!(status, Some(403 | 404))
                    || matches!(code.as_str(), "forbidden" | "not_found"))
            {
                return Err(Error::Unavailable(message.clone()));
            }
            return Err(error);
        }
        let token: Token = response.json().await.map_err(network)?;
        if token.vault_id != self.vault
            || token.local_vault_id != self.local
            || token.token.is_empty()
        {
            return Err(Error::Local("Mismatched sync credentials".into()));
        }
        let secret = token.token.clone();
        self.token.replace(Some(Rc::new(token)));
        Ok(secret)
    }
    pub fn socket_url(&self) -> Result<String> {
        transport::socket_url(&self.base, &self.vault).map_err(|s| Error::Local(s.into()))
    }
    async fn blob(
        &self,
        id: &str,
        bytes: Option<&[u8]>,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<Response> {
        let url = format!("{}{}", self.base, transport::v2::blob_path(&self.vault, id));
        for attempt in 0..2 {
            let token = self.token().await?;
            check()?;
            let mut request = self
                .client
                .request(
                    if bytes.is_some() {
                        Method::PUT
                    } else {
                        Method::GET
                    },
                    &url,
                )
                .bearer_auth(token.as_str());
            if let Some(bytes) = bytes {
                request = request
                    .header("content-type", "application/octet-stream")
                    .header("x-blob-size", bytes.len())
                    .body(bytes.to_vec());
            }
            let response = request.send().await.map_err(network)?;
            if response.status() == 401 && attempt == 0 {
                if self
                    .token
                    .borrow()
                    .as_ref()
                    .is_some_and(|t| t.token == token)
                {
                    self.token.take();
                }
                continue;
            }
            if !response.status().is_success() {
                return Err(rejected(response).await);
            }
            return Ok(response);
        }
        unreachable!()
    }
    pub async fn download(&self, id: &str, check: &dyn Fn() -> Result<()>) -> Result<Vec<u8>> {
        Ok(self
            .blob(id, None, check)
            .await?
            .bytes()
            .await
            .map_err(network)?
            .to_vec())
    }
    pub async fn upload(
        &self,
        id: &str,
        bytes: &[u8],
        check: &dyn Fn() -> Result<()>,
    ) -> std::result::Result<(), sync_runtime::transfer::UploadFailure<Error>> {
        use sync_runtime::transfer::UploadFailure;
        self.blob(id, Some(bytes), check)
            .await
            .map(drop)
            .map_err(|error| {
                if let Error::Remote {
                    status: Some(status),
                    code,
                    ..
                } = &error
                {
                    UploadFailure::Rejected {
                        status: *status,
                        code: code.clone(),
                        error,
                    }
                } else {
                    UploadFailure::Host(error)
                }
            })
    }
}

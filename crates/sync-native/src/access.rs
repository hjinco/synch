//! Bearer tokens are scoped to one server, remote vault and local replica.
//! Retry a 401 once and recheck the file operation after acquiring each token.
use crate::{Error, LocalTasks, Result};
use bytes::Bytes;
use reqwest::{Client, Method, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{cell::RefCell, rc::Rc, time::Duration};
use sync_protocol::transport::{self, v3};
use sync_resources::memory::Hold;
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Token {
    token: Zeroizing<String>,
    expires_at: u64,
    vault_id: String,
    local_vault_id: String,
}
const TIMEOUT: Duration = Duration::from_secs(60);

pub struct Access {
    #[cfg(synch_adaptive_e2e)]
    pub(crate) probe: Option<crate::session::adaptive_e2e::Probe>,
    pub vault: String,
    pub(crate) upgrade_warned: std::cell::Cell<bool>,
    pub(crate) cli_version: Option<&'static str>,
    local: String,
    base: String,
    session: Zeroizing<String>,
    client: Client,
    tasks: Option<LocalTasks<Error>>,
    token: RefCell<Option<Rc<Token>>>,
}
pub(crate) fn network(e: reqwest::Error) -> Error {
    Error::Connection(e.without_url().to_string())
}
async fn rejected(response: Response) -> Error {
    let status = response.status().as_u16();
    let body = bounded(response, CONTROL_LIMIT)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    remote_error(status, body)
}
fn remote_error(status: u16, body: Value) -> Error {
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
            #[cfg(synch_adaptive_e2e)]
            probe: None,
            tasks: None,
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(TIMEOUT)
                .read_timeout(TIMEOUT)
                .build()
                .map_err(network)?,
            base,
            vault,
            local,
            session,
            upgrade_warned: Default::default(),
            cli_version: None,
            token: Default::default(),
        })
    }
    pub(crate) fn with_tasks(mut self, tasks: LocalTasks<Error>) -> Self {
        self.tasks = Some(tasks);
        self
    }

    fn body(&self, bytes: Vec<u8>, hold: Hold) -> Bytes {
        let Some(tasks) = &self.tasks else {
            // A standalone transport has no session budget.
            return Bytes::from(bytes);
        };
        // reqwest may still own a clone after cancellation or a 401. Only
        // the final network owner signals the single-threaded ledger.
        struct Body {
            bytes: Vec<u8>,
            _signal: tokio::sync::oneshot::Sender<()>,
        }
        impl AsRef<[u8]> for Body {
            fn as_ref(&self) -> &[u8] {
                &self.bytes
            }
        }
        Bytes::from_owner(Body {
            bytes,
            _signal: tasks.hold_until_drop(hold),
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
            .timeout(TIMEOUT)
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
                && !sync_runtime::driver::errors::server_pause(Some(code), Some(message))
                && (matches!(status, Some(403 | 404))
                    || matches!(code.as_str(), "forbidden" | "not_found"))
            {
                return Err(Error::Unavailable(message.clone()));
            }
            return Err(error);
        }
        let body = Zeroizing::new(bounded(response, CONTROL_LIMIT).await?);
        let token: Token = serde_json::from_slice(&body)
            .map_err(|_| Error::Local("Invalid sync token response".into()))?;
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
    pub(crate) fn base_url(&self) -> &str {
        &self.base
    }
    pub fn socket_url(&self) -> Result<String> {
        transport::socket_url(&self.base, &self.vault).map_err(|s| Error::Local(s.into()))
    }
    async fn blob(
        &self,
        id: &str,
        bytes: Option<&Bytes>,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<Response> {
        let url = format!("{}{}", self.base, transport::v2::blob_path(&self.vault, id));
        let response = self
            .authorized(check, || {
                let mut request = self.client.request(
                    if bytes.is_some() {
                        Method::PUT
                    } else {
                        Method::GET
                    },
                    &url,
                );
                if let Some(bytes) = bytes {
                    request = request
                        .header("content-type", "application/octet-stream")
                        .header("x-blob-size", bytes.len())
                        .body(bytes.clone());
                }
                request.timeout(TIMEOUT)
            })
            .await?;
        if !response.status().is_success() {
            return Err(rejected(response).await);
        }
        Ok(response)
    }

    async fn authorized(
        &self,
        check: &dyn Fn() -> Result<()>,
        build: impl Fn() -> reqwest::RequestBuilder,
    ) -> Result<Response> {
        for attempt in 0..2 {
            let token = self.token().await?;
            check()?;
            let request = build().bearer_auth(token.as_str());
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
            return Ok(response);
        }
        unreachable!()
    }
    pub(crate) async fn whole(
        &self,
        object: v3::Whole,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<Response> {
        let url = format!("{}{}", self.base.trim_end_matches('/'), object.path());
        // A healthy whole-file transfer can last longer than a minute.
        // Keep the connection and idle-read deadlines, without a total cap.
        let response = self.authorized(check, || self.client.get(&url)).await?;
        let status = response.status().as_u16();
        if status != 200 {
            let bytes = bounded(response, CONTROL_LIMIT).await?;
            return Err(remote_error(
                status,
                serde_json::from_slice(&bytes).unwrap_or_default(),
            ));
        }
        if response
            .content_length()
            .is_some_and(|n| n != object.stored())
        {
            return Err(Error::Local("Unexpected legacy response size".into()));
        }
        Ok(response)
    }

    pub async fn download(
        &self,
        id: &str,
        limit: usize,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<Vec<u8>> {
        let mut bytes = bounded(self.blob(id, None, check).await?, limit).await?;
        // A chunked body may end between growth steps. Do not consume the
        // next file's share of a batched reservation with unused capacity.
        bytes.shrink_to_fit();
        Ok(bytes)
    }
    pub async fn upload(
        &self,
        id: &str,
        bytes: Vec<u8>,
        hold: Hold,
        check: &dyn Fn() -> Result<()>,
    ) -> std::result::Result<(), sync_protocol::transport::v2::UploadFailure<Error>> {
        use sync_protocol::transport::v2::UploadFailure;
        #[cfg(synch_adaptive_e2e)]
        if let Some(probe) = &self.probe {
            probe.upload();
        }
        let body = self.body(bytes, hold);
        self.blob(id, Some(&body), check)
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

// A complete status page contains at most 256 child descriptors.
const CONTROL_LIMIT: usize = 128 * 1024;

async fn bounded(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    let too_large = || Error::Local("Transfer response exceeds its bound".into());
    let length = response.content_length();
    if length.is_some_and(|n| n > limit as u64) {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    let allocation = |_| Error::Local("Cannot allocate transfer response".into());
    bytes
        .try_reserve_exact(length.unwrap_or(0) as usize)
        .map_err(allocation)?;
    while let Some(chunk) = response.chunk().await.map_err(network)? {
        if chunk.len() > limit - bytes.len() {
            return Err(too_large());
        }
        // A chunked v2 response may have no size hint at all. Grow only
        // as needed, without allowing Vec's doubling to pass the grant.
        let needed = bytes.len() + chunk.len();
        if needed > bytes.capacity() {
            let target = needed.max(bytes.capacity().saturating_mul(2)).min(limit);
            bytes
                .try_reserve_exact(target - bytes.len())
                .map_err(allocation)?;
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

impl v3::Host for Access {
    type Error = Error;
    type Bytes = Vec<u8>;
    fn invalid(message: &'static str) -> Error {
        Error::Local(message.into())
    }

    async fn execute(
        &self,
        request: &v3::Request,
        body: Option<&Vec<u8>>,
        hold: Hold,
        check: Box<dyn Fn() -> Result<()>>,
    ) -> Result<(u16, v3::Reply<Vec<u8>>)> {
        #[cfg(synch_adaptive_e2e)]
        if let Some(probe) = &self.probe
            && request.path().starts_with("/v1/sync/transfers/")
        {
            probe.upload();
            if body.is_some() {
                probe.hold("upload");
            }
        }
        let method = Method::from_bytes(request.method().as_bytes())
            .map_err(|_| Self::invalid("Invalid transfer method"))?;
        let url = format!("{}{}", self.base.trim_end_matches('/'), request.path());
        let body = body.map(|bytes| self.body(bytes.clone(), hold.clone()));
        let response = self
            .authorized(&check, || {
                let mut builder = self.client.request(method.clone(), &url).timeout(TIMEOUT);
                for (&key, value) in request.headers() {
                    builder = builder.header(key, value);
                }
                if let Some(bytes) = &body {
                    builder.body(bytes.clone())
                } else if let Some(json) = request.json_body() {
                    builder.body(json.to_owned())
                } else {
                    builder
                }
            })
            .await?;
        let status = response.status().as_u16();
        let reply = if !response.status().is_success() {
            let bytes = bounded(response, CONTROL_LIMIT).await?;
            return Err(remote_error(
                status,
                serde_json::from_slice(&bytes).unwrap_or_default(),
            ));
        } else if status == 204 {
            v3::Reply::Empty
        } else if let Some(limit) = request.download_limit() {
            v3::Reply::Ciphertext(bounded(response, limit).await?)
        } else {
            let bytes = bounded(response, CONTROL_LIMIT).await?;
            v3::Reply::Json(
                serde_json::from_slice(&bytes)
                    .map_err(|_| Self::invalid("Invalid transfer JSON"))?,
            )
        };
        #[cfg(synch_adaptive_e2e)]
        if let Some(probe) = &self.probe {
            probe.completed(request, &reply).await?;
        }
        Ok((status, reply))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Executor;
    use futures_util::FutureExt;
    use sync_resources::memory::{ByteBudget, Reservation};

    #[test]
    fn late_http_body_clone_keeps_its_charge_across_cancellation() {
        let mut executor = Executor::default();
        let tasks = executor.tasks(Error::closed, Error::congested);
        let access = Access::new(
            "https://server".into(),
            "vault".into(),
            "replica".into(),
            Zeroizing::new("test".into()),
        )
        .unwrap()
        .with_tasks(tasks);
        let budget = ByteBudget::<Vec<u8>, String>::bounded(8, str::to_owned).unwrap();
        let grant = executor.run(budget.request_bulk(8)).unwrap();
        let body = access.body(vec![7; 8], grant.hold(8).unwrap());
        let network = body.slice(0..1);
        drop(body);
        grant.release();
        let mut next = Box::pin(budget.request_bulk(8));
        assert!(next.as_mut().now_or_never().is_none());
        assert_eq!(budget.usage().retained, 8.);
        std::thread::spawn(move || drop(network)).join().unwrap();
        drop(executor.run(next).unwrap());
        assert_eq!(budget.usage().retained, 0.);
        assert_eq!(budget.usage().reserved, 0.);
    }
}

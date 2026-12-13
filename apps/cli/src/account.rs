use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{
    Url,
    blocking::{Client, RequestBuilder},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, IsTerminal},
    path::Path,
    thread,
    time::{Duration, Instant},
};
use sync_native::{
    app_data::AppData,
    credentials::{Credentials, VaultKey},
};
use zeroize::Zeroizing;

pub struct Api {
    pub base: String,
    client: Client,
}
#[derive(Deserialize)]
pub struct User {
    pub id: String,
    email: String,
    name: Option<String>,
}
impl User {
    pub fn label(&self) -> &str {
        if self.email.is_empty() {
            self.name.as_deref().unwrap_or(&self.id)
        } else {
            &self.email
        }
    }
}
impl Api {
    pub fn new(input: &str) -> Result<Self> {
        let url = Url::parse(input.trim())?;
        ensure!(
            matches!(url.scheme(), "https" | "http")
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none(),
            "Invalid API base URL"
        );
        Ok(Self {
            base: url.as_str().trim_end_matches('/').into(),
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(30))
                .build()?,
        })
    }
    fn post(&self, path: &str, body: Value) -> RequestBuilder {
        self.client.post(format!("{}{path}", self.base)).json(&body)
    }
    pub fn server_version(&self) -> Option<String> {
        #[derive(Deserialize)]
        struct Health {
            ok: bool,
            service: String,
            version: String,
        }
        let response = self
            .client
            .get(format!("{}/health", self.base))
            .timeout(Duration::from_secs(3))
            .send()
            .ok()?;
        if response.status() != 200 {
            return None;
        }
        let health: Health = response.json().ok()?;
        let version = health.version;
        (health.ok
            && health.service == "synch-api"
            && !version.is_empty()
            && version.len() <= 64
            && version
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+')))
        .then_some(version)
    }
    pub fn identity(&self, token: &str) -> Result<Option<User>> {
        #[derive(Deserialize)]
        struct Session {
            user: Option<User>,
        }
        let response = self
            .client
            .get(format!("{}/v1/auth/get-session", self.base))
            .bearer_auth(token)
            .send()?;
        if response.status() == 401 || response.status() == 403 {
            return Ok(None);
        }
        Ok(response
            .error_for_status()?
            .json::<Option<Session>>()?
            .and_then(|s| s.user))
    }
    pub fn login(&self, data: &AppData, old: &Credentials) -> Result<()> {
        if let Some(token) = old.token(&self.base)
            && let Some(user) = self.identity(token)?
        {
            println!("Already signed in as {}.", user.label());
            return Ok(());
        }
        #[derive(Deserialize)]
        struct Device {
            device_code: String,
            user_code: String,
            verification_uri_complete: String,
            expires_in: u64,
            interval: u64,
        }
        let device: Device = self
            .post("/v1/auth/device/code", json!({"client_id":"synch-cli"}))
            .send()?
            .error_for_status()?
            .json()?;
        println!(
            "Open this URL to sign in:\n  {}\nCode: {}",
            device.verification_uri_complete, device.user_code
        );
        let started = Instant::now();
        let lifetime = Duration::from_secs(device.expires_in);
        let mut interval = Duration::from_secs(device.interval.max(1));
        while started.elapsed() < lifetime {
            thread::sleep(interval.min(lifetime.saturating_sub(started.elapsed())));
            if started.elapsed() >= lifetime {
                break;
            }
            let request = json!({
                "client_id": "synch-cli",
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                "device_code": device.device_code
            });
            let response = self.post("/v1/auth/device/token", request).send()?;
            let status = response.status();
            #[derive(Deserialize)]
            struct Poll {
                access_token: Option<Zeroizing<String>>,
                error: Option<String>,
            }
            let poll: Poll = response.json()?;
            if status.is_success() {
                let token = poll.access_token.context("Missing access token")?;
                let user = self
                    .identity(&token)?
                    .context("Approved login did not create a session")?;
                data.update_credentials(|s| {
                    s.require_same_session(old)?;
                    *s = Credentials {
                        api_base_url: self.base.clone(),
                        session_token: token,
                        ..Default::default()
                    };
                    Ok(())
                })?;
                println!("Signed in as {}.", user.label());
                return Ok(());
            }
            match poll.error.as_deref() {
                Some("authorization_pending") => (),
                Some("slow_down") => interval = interval.saturating_add(Duration::from_secs(5)),
                Some("access_denied") => bail!("Device authorization denied"),
                Some("expired_token") => break,
                _ => bail!("Device authorization failed ({status})"),
            }
        }
        bail!("Device code expired")
    }
    pub fn logout(&self, data: &AppData, old: &Credentials) -> Result<()> {
        if let Some(token) = old.token(&self.base)
            && self
                .post("/v1/auth/sign-out", json!({}))
                .bearer_auth(token)
                .send()
                .and_then(|r| r.error_for_status())
                .is_err()
        {
            eprintln!("Server sign-out failed. Clearing local credentials.");
        }
        data.update_credentials(|s| {
            s.require_same_session(old)?;
            *s = Credentials::default();
            Ok(())
        })?;
        println!("Cleared stored session and vault keys.");
        Ok(())
    }
    pub fn connect(&self, data: &AppData, old: &Credentials, root: &Path, id: &str) -> Result<()> {
        let token = old
            .token(&self.base)
            .ok_or(crate::UsageError("Sign in with synch login first"))?;
        let user = self
            .identity(token)?
            .ok_or(crate::UsageError("Session rejected. Run synch login."))?;
        let mut url = Url::parse(&self.base)?;
        ensure!(
            !id.trim().is_empty() && id != "." && id != "..",
            "Invalid vault ID"
        );
        url.path_segments_mut()
            .map_err(|_| anyhow::anyhow!("Invalid API URL"))?
            .pop_if_empty()
            .extend(["v1", "vaults", id, "bootstrap"]);
        #[derive(Deserialize)]
        struct Vault {
            id: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wrapper {
            kind: String,
            user_id: Option<String>,
            revoked_at: Option<String>,
            envelope: Value,
        }
        #[derive(Deserialize)]
        struct Bootstrap {
            vault: Vault,
            wrappers: Vec<Wrapper>,
        }
        let result: Bootstrap = self
            .client
            .get(url)
            .bearer_auth(token)
            .send()?
            .error_for_status()?
            .json()?;
        ensure!(result.vault.id == id, "Vault ID mismatch");
        let active = |w: &&Wrapper| w.kind == "password" && w.revoked_at.is_none();
        let wrapper = result
            .wrappers
            .iter()
            .filter(active)
            .find(|w| w.user_id.as_deref() == Some(&user.id))
            .or_else(|| {
                result
                    .wrappers
                    .iter()
                    .filter(active)
                    .find(|w| w.user_id.is_none())
            })
            .context("No active password wrapper")?;
        let envelope = serde_json::from_value(wrapper.envelope.clone())?;
        let binding = vault_crypto::Binding {
            vault_id: id.into(),
            user_id: user.id.clone(),
        };
        let password = read_password()?;
        let key = sync_native::Executor::default().run(vault_crypto::unwrap_password(
            &vault_crypto::NativeHost,
            password.as_bytes(),
            &envelope,
            Some(&binding),
        ))?;
        data.update_credentials(|s| {
            s.require_same_session(old)?;
            let (replica, _store) = data.connect(root, &self.base, id)?;
            s.vaults.insert(
                replica.id(),
                VaultKey {
                    remote_vault_id: id.into(),
                    user_id: user.id,
                    key: Zeroizing::new(STANDARD.encode(&key[..])),
                },
            );
            Ok(())
        })?;
        println!("Connected {} to {id}.", root.display());
        Ok(())
    }
}
fn read_password() -> Result<Zeroizing<String>> {
    if io::stdin().is_terminal() {
        return Ok(Zeroizing::new(rpassword::prompt_password(
            "Vault password: ",
        )?));
    }
    let mut line = Zeroizing::new(String::new());
    io::stdin().read_line(&mut line)?;
    if line.ends_with('\n') {
        line.pop();
        if line.ends_with('\r') {
            line.pop();
        }
    }
    Ok(line)
}

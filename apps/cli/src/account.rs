use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{
    Url,
    blocking::{Client, RequestBuilder},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, IsTerminal, Write},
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
                    apply_login_credentials(s, &self.base, &user.id, token);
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
    fn fetch_vaults(&self, token: &str) -> Result<Vec<RemoteVault>> {
        #[derive(Deserialize)]
        struct VaultList {
            vaults: Vec<RemoteVault>,
        }
        let response = self
            .client
            .get(format!("{}/v1/vaults", self.base))
            .bearer_auth(token)
            .send()?;
        if response.status() == 401 || response.status() == 403 {
            return Err(crate::UsageError("Session rejected. Run synch login.").into());
        }
        Ok(response.error_for_status()?.json::<VaultList>()?.vaults)
    }
    pub fn list_vaults(&self, old: &Credentials) -> Result<()> {
        let token = old
            .token(&self.base)
            .ok_or(crate::UsageError("Sign in with synch login first"))?;
        let vaults = self.fetch_vaults(token)?;
        if vaults.is_empty() {
            println!("No remote vaults found.");
            return Ok(());
        }
        for vault in vaults {
            println!("{}  {}", vault.id, vault.name);
        }
        Ok(())
    }
    pub fn connect(
        &self,
        data: &AppData,
        old: &Credentials,
        root: &Path,
        vault_id: Option<&str>,
        vault_query: Option<&str>,
    ) -> Result<()> {
        let token = old
            .token(&self.base)
            .ok_or(crate::UsageError("Sign in with synch login first"))?;
        let user = self
            .identity(token)?
            .ok_or(crate::UsageError("Session rejected. Run synch login."))?;
        let id = match (vault_id, vault_query) {
            (Some(id), _) => id.trim().to_string(),
            (None, Some(query)) => {
                let vaults = self.fetch_vaults(token)?;
                resolve_vault_query(&vaults, query)?.id.clone()
            }
            (None, None) => {
                if !io::stdin().is_terminal() {
                    return Err(crate::UsageError(
                        "Specify --vault-id <id> or a vault name when running non-interactively",
                    )
                    .into());
                }
                let vaults = self.fetch_vaults(token)?;
                prompt_vault_selection(&vaults)?.id.clone()
            }
        };
        let mut url = Url::parse(&self.base)?;
        ensure!(
            !id.trim().is_empty() && id != "." && id != "..",
            "Invalid vault ID"
        );
        url.path_segments_mut()
            .map_err(|_| anyhow::anyhow!("Invalid API URL"))?
            .pop_if_empty()
            .extend(["v1", "vaults", &id, "bootstrap"]);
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
            .context("No active password wrapper found for this vault.")?;
        let envelope = serde_json::from_value(wrapper.envelope.clone())?;
        let binding = vault_crypto::Binding {
            vault_id: id.clone(),
            user_id: user.id.clone(),
        };
        let password = read_password()?;
        let key = sync_native::Executor::default()
            .run(vault_crypto::unwrap_password(
                &vault_crypto::NativeHost,
                password.as_bytes(),
                &envelope,
                Some(&binding),
            ))
            .map_err(map_unwrap_error)?;
        data.update_credentials(|s| {
            s.require_same_session(old)?;
            let (replica, _store) = data.connect(root, &self.base, &id)?;
            s.vaults.insert(
                replica.id(),
                VaultKey {
                    remote_vault_id: id.clone(),
                    user_id: user.id,
                    key: Zeroizing::new(STANDARD.encode(&key[..])),
                },
            );
            Ok(())
        })?;
        println!("Connected {} to {id}.", root.display());
        Ok(())
    }
    pub fn disconnect(&self, data: &AppData, old: &Credentials, root: &Path) -> Result<()> {
        let replica = data.lookup(root)?.ok_or(crate::UsageError(
            "This directory is not connected to a remote vault",
        ))?;
        let mut removed = false;
        data.update_credentials(|s| {
            s.require_same_session(old)?;
            if s.api_base_url == self.base {
                removed = s.vaults.remove(&replica.id()).is_some();
            }
            Ok(())
        })?;
        if !removed {
            return Err(
                crate::UsageError("This directory is not connected to a remote vault").into(),
            );
        }
        println!("Disconnected {}.", root.display());
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
struct RemoteVault {
    id: String,
    name: String,
}

fn apply_login_credentials(
    credentials: &mut Credentials,
    api_base: &str,
    user_id: &str,
    token: Zeroizing<String>,
) {
    if credentials.api_base_url == api_base {
        credentials.vaults.retain(|_, vault| vault.user_id == user_id);
    } else {
        credentials.vaults.clear();
        credentials.api_base_url = api_base.into();
    }
    credentials.session_token = token;
}

fn resolve_vault_query<'a>(vaults: &'a [RemoteVault], query: &str) -> Result<&'a RemoteVault> {
    let trimmed = query.trim();
    ensure!(!trimmed.is_empty(), "Invalid vault name or ID");
    if let Some(vault) = vaults.iter().find(|v| v.id == trimmed) {
        return Ok(vault);
    }
    let exact: Vec<&RemoteVault> = vaults.iter().filter(|v| v.name == trimmed).collect();
    if exact.len() == 1 {
        return Ok(exact[0]);
    }
    if exact.len() > 1 {
        let choices = exact
            .iter()
            .map(|v| format!("{} ({})", v.name, v.id))
            .collect::<Vec<_>>()
            .join(", ");
        bail!("Multiple remote vaults match \"{trimmed}\": {choices}. Pass --vault-id <id>.");
    }
    let lower = trimmed.to_lowercase();
    let insensitive: Vec<&RemoteVault> = vaults
        .iter()
        .filter(|v| v.name.to_lowercase() == lower)
        .collect();
    if insensitive.len() == 1 {
        return Ok(insensitive[0]);
    }
    if insensitive.len() > 1 {
        let choices = insensitive
            .iter()
            .map(|v| format!("{} ({})", v.name, v.id))
            .collect::<Vec<_>>()
            .join(", ");
        bail!("Multiple remote vaults match \"{trimmed}\": {choices}. Pass --vault-id <id>.");
    }
    bail!("No remote vault matching \"{trimmed}\". Run `synch vault list` to see available vaults.")
}

fn prompt_vault_selection(vaults: &[RemoteVault]) -> Result<&RemoteVault> {
    if vaults.is_empty() {
        return Err(crate::UsageError(
            "No remote vaults found. Create a vault in the Web App or Obsidian first.",
        )
        .into());
    }
    for (index, vault) in vaults.iter().enumerate() {
        println!("{}) {} ({})", index + 1, vault.name, vault.id);
    }
    if vaults.len() == 1 {
        print!("Select a vault [1]: ");
    } else {
        print!("Select a vault [1-{}]: ", vaults.len());
    }
    io::stdout().flush()?;
    let mut input = String::new();
    io::stdin().read_line(&mut input)?;
    let trimmed = input.trim();
    let selection = if trimmed.is_empty() && vaults.len() == 1 {
        1
    } else {
        trimmed
            .parse::<usize>()
            .map_err(|_| crate::UsageError("Invalid vault selection"))?
    };
    vaults
        .get(selection.wrapping_sub(1))
        .ok_or_else(|| crate::UsageError("Invalid vault selection").into())
}

fn map_unwrap_error(error: vault_crypto::Error) -> anyhow::Error {
    if error.to_string() == "Vault key authentication failed" {
        anyhow::anyhow!("Unable to unlock vault. Check the password and try again.")
    } else {
        error.into()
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

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_credentials(api_base_url: &str, entries: &[(&str, &str, &str)]) -> Credentials {
        let mut vaults = serde_json::Map::new();
        for (replica_id, remote_vault_id, user_id) in entries {
            vaults.insert(
                (*replica_id).into(),
                json!({
                    "remoteVaultId": remote_vault_id,
                    "userId": user_id,
                    "key": "secret",
                }),
            );
        }
        serde_json::from_value(json!({
            "apiBaseUrl": api_base_url,
            "sessionToken": "old-token",
            "vaults": vaults,
        }))
        .unwrap()
    }

    #[test]
    fn relogin_preserves_vault_keys_for_same_account_and_server() {
        let mut creds = sample_credentials(
            "https://api.synch.run",
            &[
                ("00000000-0000-0000-0000-000000000001", "v1", "user-1"),
                ("00000000-0000-0000-0000-000000000002", "v2", "user-1"),
                ("00000000-0000-0000-0000-000000000003", "v3", "user-2"),
            ],
        );
        apply_login_credentials(
            &mut creds,
            "https://api.synch.run",
            "user-1",
            Zeroizing::new("new-token".into()),
        );
        assert_eq!(creds.api_base_url, "https://api.synch.run");
        assert_eq!(creds.session_token.as_str(), "new-token");
        let kept: Vec<&str> = creds
            .vaults
            .values()
            .map(|v| v.remote_vault_id.as_str())
            .collect();
        assert_eq!(kept, vec!["v1", "v2"]);
    }

    #[test]
    fn relogin_clears_vault_keys_when_account_or_server_changes() {
        let mut creds = sample_credentials(
            "https://api.synch.run",
            &[("00000000-0000-0000-0000-000000000001", "v1", "user-1")],
        );
        apply_login_credentials(
            &mut creds,
            "https://api.synch.run",
            "user-2",
            Zeroizing::new("new-token".into()),
        );
        assert!(creds.vaults.is_empty());

        let mut creds = sample_credentials(
            "https://api.synch.run",
            &[("00000000-0000-0000-0000-000000000001", "v1", "user-2")],
        );
        apply_login_credentials(
            &mut creds,
            "https://selfhosted.example",
            "user-2",
            Zeroizing::new("other-token".into()),
        );
        assert_eq!(creds.api_base_url, "https://selfhosted.example");
        assert!(creds.vaults.is_empty());
    }

    #[test]
    fn resolves_vault_by_id_or_name_and_rejects_ambiguity() {
        let vaults = vec![
            RemoteVault {
                id: "id-1".into(),
                name: "Personal".into(),
            },
            RemoteVault {
                id: "id-2".into(),
                name: "Work".into(),
            },
            RemoteVault {
                id: "id-3".into(),
                name: "Work".into(),
            },
        ];
        assert_eq!(resolve_vault_query(&vaults, "id-2").unwrap().id, "id-2");
        assert_eq!(
            resolve_vault_query(&vaults, "Personal").unwrap().id,
            "id-1"
        );
        assert_eq!(
            resolve_vault_query(&vaults, "personal").unwrap().id,
            "id-1"
        );
        assert!(
            resolve_vault_query(&vaults, "Work")
                .unwrap_err()
                .to_string()
                .contains("--vault-id")
        );
        assert!(
            resolve_vault_query(&vaults, "Missing")
                .unwrap_err()
                .to_string()
                .contains("synch vault list")
        );
    }

    #[test]
    fn wrong_password_maps_to_friendly_unlock_message() {
        let envelope = sync_native::Executor::default()
            .run(vault_crypto::wrap_password(
                &vault_crypto::NativeHost,
                b"correct-password-123",
                &[7u8; 32],
                Some(vault_crypto::Binding {
                    vault_id: "v1".into(),
                    user_id: "u1".into(),
                }),
                vault_crypto::KdfOptions::default(),
            ))
            .unwrap();
        let binding = vault_crypto::Binding {
            vault_id: "v1".into(),
            user_id: "u1".into(),
        };
        let err = sync_native::Executor::default()
            .run(vault_crypto::unwrap_password(
                &vault_crypto::NativeHost,
                b"wrong-password-123",
                &envelope,
                Some(&binding),
            ))
            .map_err(map_unwrap_error)
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "Unable to unlock vault. Check the password and try again."
        );
    }
}

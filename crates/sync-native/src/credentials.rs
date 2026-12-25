use crate::{
    Error, Result,
    app_data::{AppData, check_file, private_dir},
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, fs, io::ErrorKind};
use tempfile::NamedTempFile;
use uuid::Uuid;
use zeroize::Zeroizing;

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Credentials {
    pub api_base_url: String,
    pub session_token: Zeroizing<String>,
    pub vaults: BTreeMap<Uuid, VaultKey>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultKey {
    pub remote_vault_id: String,
    pub user_id: String,
    pub key: Zeroizing<String>,
}
impl AppData {
    pub fn credentials(&self) -> Result<Credentials> {
        let path = self.path().join("credentials.json");
        check_file(&path)?;
        match fs::File::open(path) {
            Ok(file) => serde_json::from_reader(file)
                .map_err(|e| Error::Local(format!("Cannot read saved credentials: {e}"))),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(Credentials::default()),
            Err(e) => Err(e.into()),
        }
    }
    pub fn update_credentials(
        &self,
        change: impl FnOnce(&mut Credentials) -> Result<()>,
    ) -> Result<()> {
        let _lock = self.lock_credentials()?;
        let mut state = self.credentials()?;
        change(&mut state)?;
        self.save_credentials(&state)
    }
    pub(crate) fn lock_credentials(&self) -> Result<fs::File> {
        private_dir(self.path())?;
        let path = self.path().join("credentials.lock");
        check_file(&path)?;
        let lock = fs::File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path)?;
        lock.lock()?;
        Ok(lock)
    }
    pub(crate) fn save_credentials(&self, state: &Credentials) -> Result<()> {
        let mut tmp = NamedTempFile::new_in(self.path())?;
        serde_json::to_writer(&mut tmp, state)?;
        tmp.as_file().sync_all()?;
        tmp.persist(self.path().join("credentials.json"))
            .map_err(|e| e.error)?;
        #[cfg(unix)]
        fs::File::open(self.path())?.sync_all()?;
        Ok(())
    }
}
impl Credentials {
    pub fn token(&self, url: &str) -> Option<&str> {
        (url == self.api_base_url && !self.session_token.is_empty())
            .then_some(self.session_token.as_str())
    }
    pub fn require_same_session(&self, other: &Self) -> Result<()> {
        if self.api_base_url != other.api_base_url || self.session_token != other.session_token {
            return Err(Error::Local(
                "Login changed while the command was running. Please retry.".into(),
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn credentials_are_scoped_and_a_stale_command_cannot_replace_a_login() {
        let dir = tempfile::tempdir().unwrap();
        let config = AppData::at(&dir.path().join("config")).unwrap();
        let original = config.credentials().unwrap();
        config
            .update_credentials(|s| {
                s.api_base_url = "https://example.test".into();
                s.session_token = Zeroizing::new("session".into());
                Ok(())
            })
            .unwrap();
        let current = config.credentials().unwrap();
        assert_eq!(current.token("https://example.test"), Some("session"));
        assert!(current.token("https://another.test").is_none());
        assert!(
            config
                .update_credentials(|s| s.require_same_session(&original))
                .is_err()
        );
    }
}

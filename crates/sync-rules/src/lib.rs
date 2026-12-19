//! Vault selection is shared by local scans and remote application. A path can
//! be eligible for a remote update even when this device excludes its content.
mod config;
mod files;
mod portable;
mod settings;

pub use config::{ConfigRules, denied};
pub use files::*;
pub use portable::*;
use serde::{Deserialize, Serialize};

/// Storage aliases can change without a device rule version change.
pub enum Exclusion {
    Rule(bool),
    Storage(bool),
}

impl Exclusion {
    pub fn excluded(&self) -> bool {
        match self {
            Self::Rule(value) | Self::Storage(value) => *value,
        }
    }
}

/// Candidate key for storage aliases. Keep the original spelling for I/O and
/// confirm identity with the filesystem before treating two paths as one.
/// Match NFC followed by locale-independent lowercase, including final sigma.
pub fn path_alias_key(path: &str) -> String {
    use icu_casemap::CaseMapper;
    use icu_normalizer::ComposingNormalizer;
    if path.is_ascii() {
        return path.to_ascii_lowercase();
    }
    let normalized = ComposingNormalizer::new_nfc().normalize(path);
    CaseMapper::new()
        .lowercase_to_string(&normalized, &icu_locale_core::langid!("und"))
        .into_owned()
}

pub fn normalize(path: &str) -> &str {
    sync_platform::trim_js(path).trim_matches('/')
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PathClass {
    Normal,
    ReservedNeverSync,
    ReservedConfigManaged,
}

pub fn classify(path: &str, config_dir: &str) -> PathClass {
    let path = normalize(path);
    if path.split('/').any(|s| {
        s.eq_ignore_ascii_case(".synch") || matches!(s, ".git" | ".trash" | "node_modules")
    }) {
        PathClass::ReservedNeverSync
    } else if !config_dir.is_empty() && path.split('/').next() == Some(config_dir) {
        PathClass::ReservedConfigManaged
    } else {
        PathClass::Normal
    }
}

/// V3 keeps disabled settings for replay. Private paths must never enter
/// the transfer queue, including aliases on case-insensitive storage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigPath {
    Ordinary,
    Enabled,
    Disabled,
    Private,
}

pub fn forbidden(path: &str, config_dir: &str) -> bool {
    classify(path, config_dir) == PathClass::ReservedNeverSync || config::denied(path, config_dir)
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathRules {
    pub file_rules: FileRules,
    pub vault_config_rules: ConfigRules,
    pub config_dir: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub included: bool,
    pub excluded_by_device: bool,
    pub managed_config: bool,
    pub accept_remote: bool,
    pub prefer_remote: bool,
}

impl PathRules {
    pub fn config_path(&self, path: &str) -> ConfigPath {
        let root = path.split('/').next().unwrap_or_default();
        // Avoid Unicode normalization on every ordinary file in a large vault.
        if root.is_empty() {
            return ConfigPath::Ordinary;
        }
        if root != self.config_dir {
            let alias = if root.is_ascii() && self.config_dir.is_ascii() {
                root.eq_ignore_ascii_case(&self.config_dir)
            } else {
                path_alias_key(root) == path_alias_key(&self.config_dir)
            };
            return if alias {
                ConfigPath::Private
            } else {
                ConfigPath::Ordinary
            };
        }
        let key = path_alias_key(path);
        let dir = path_alias_key(root);
        if forbidden(&key, &dir) {
            return ConfigPath::Private;
        }
        if self.vault_config_rules.includes(path, &self.config_dir)
            && self.vault_config_rules.includes(&key, &dir)
        {
            ConfigPath::Enabled
        } else {
            ConfigPath::Disabled
        }
    }

    pub fn needs_polling(&self) -> bool {
        !self.file_rules.included_hidden_folders.is_empty() || self.vault_config_rules.enabled
    }

    pub fn select(&self, path: &str, deleted: bool) -> Selection {
        let class = classify(path, &self.config_dir);
        let managed_config = class == PathClass::ReservedConfigManaged;
        let forbidden = class == PathClass::ReservedNeverSync || denied(path, &self.config_dir);
        let selected = match class {
            PathClass::Normal => self.file_rules.includes(path, &self.config_dir),
            PathClass::ReservedConfigManaged => {
                self.vault_config_rules.includes(path, &self.config_dir)
            }
            PathClass::ReservedNeverSync => false,
        };
        let included = !forbidden && selected;
        // A tombstone may remove an already tracked non-portable path.
        let accept_remote = !forbidden
            && (deleted || portable(path))
            && if managed_config {
                included
            } else {
                self.file_rules.allows_hidden(path)
            };
        Selection {
            included,
            excluded_by_device: class == PathClass::Normal && !selected,
            managed_config,
            accept_remote,
            prefer_remote: managed_config && included,
        }
    }
}

#[cfg(test)]
mod tests;

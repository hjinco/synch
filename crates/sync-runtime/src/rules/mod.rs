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
    pub fn excluded(self) -> bool {
        match self {
            Self::Rule(value) | Self::Storage(value) => value,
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
    crate::trim_js(path).trim_matches('/')
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PathClass {
    Normal,
    ReservedNeverSync,
    ReservedConfigManaged,
}

pub fn classify(path: &str, config_dir: &str) -> PathClass {
    let path = normalize(path);
    if path
        .split('/')
        .any(|s| matches!(s, ".git" | ".trash" | ".synch" | "node_modules"))
    {
        PathClass::ReservedNeverSync
    } else if !config_dir.is_empty() && path.split('/').next() == Some(config_dir) {
        PathClass::ReservedConfigManaged
    } else {
        PathClass::Normal
    }
}

pub fn forbidden(path: &str, config_dir: &str) -> bool {
    classify(path, config_dir) == PathClass::ReservedNeverSync || config::denied(path, config_dir)
}

#[derive(Deserialize)]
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

pub fn conflict_policy(value: &str) -> crate::conflict::Policy {
    use crate::conflict::Policy;
    match value {
        "prefer-remote" => Policy::PreferRemote,
        _ => Policy::ConflictCopy,
    }
}

#[cfg(test)]
mod tests;

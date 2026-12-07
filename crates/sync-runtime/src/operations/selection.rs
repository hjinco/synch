use crate::rules::PathRules;
use std::cell::OnceCell;

pub struct FileSelection {
    pub rules: PathRules,
    prefixes: OnceCell<Vec<String>>,
}

impl FileSelection {
    pub fn new(rules: PathRules) -> Self {
        Self {
            rules,
            prefixes: OnceCell::new(),
        }
    }

    pub fn excludes_upload(&self, path: &str, deferred: bool) -> bool {
        let policy = self.rules.select(path, false);
        if policy.managed_config {
            !policy.included
        } else {
            deferred && policy.excluded_by_device
        }
    }

    // Storage decides whether two spellings refer to the same file. Only
    // request that lookup for paths under a potentially excluded directory.
    pub fn check_alias<E>(
        &self,
        folded: &str,
        fold: impl Fn(&str) -> Result<String, E>,
    ) -> Result<bool, E> {
        if self.prefixes.get().is_none() {
            let dirs = self
                .rules
                .file_rules
                .excluded_folders
                .iter()
                .map(|dir| fold(dir).map(|name| name + "/"))
                .collect::<Result<Vec<_>, _>>()?;
            let _ = self.prefixes.set(dirs);
        }
        Ok(self
            .prefixes
            .get()
            .unwrap()
            .iter()
            .any(|dir| folded.starts_with(dir)))
    }
}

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

    /// None requires looking up the actual spelling on disk and checking it
    /// against the rules in effect when the lookup completes.
    pub fn alias_exclusion<E>(
        &self,
        path: &str,
        fold: impl Fn(&str) -> Result<String, E>,
    ) -> Result<Option<bool>, E> {
        let folded = fold(path)?;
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
        let possible_alias = self
            .prefixes
            .get()
            .unwrap()
            .iter()
            .any(|dir| folded.starts_with(dir));
        if !possible_alias {
            return Ok(Some(false));
        }
        Ok((!self.rules.select(path, false).included).then_some(true))
    }
}

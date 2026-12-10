use crate::rules::{Exclusion, PathRules, path_alias_key};
use std::{cell::OnceCell, rc::Rc};

pub struct FileSelection {
    pub rules: Rc<PathRules>,
    prefixes: OnceCell<Vec<String>>,
}

impl FileSelection {
    pub fn new(rules: PathRules) -> Self {
        Self {
            rules: Rc::new(rules),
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

    /// Resolving a stored spelling can yield to a settings change. Read the rules
    /// again before deciding whether the resolved path is included.
    pub(crate) async fn resolve_alias<E>(
        path: &str,
        current: impl Fn() -> Result<Rc<Self>, E>,
        resolve: impl AsyncFnOnce() -> Result<String, E>,
    ) -> Result<Exclusion, E> {
        if let Some(excluded) = current()?.alias_exclusion(path) {
            return Ok(Exclusion::Rule(excluded));
        }
        let stored = resolve().await?;
        Ok(Exclusion::Storage(
            !current()?.rules.select(&stored, false).included,
        ))
    }

    /// None requires looking up the actual spelling on disk and checking it
    /// against the rules in effect when the lookup completes.
    pub(super) fn alias_exclusion(&self, path: &str) -> Option<bool> {
        let prefixes = self.prefixes.get_or_init(|| {
            self.rules
                .file_rules
                .excluded_folders
                .iter()
                .map(|dir| path_alias_key(dir) + "/")
                .collect()
        });
        if prefixes.is_empty() {
            return Some(false);
        }
        let folded = path_alias_key(path);
        if !prefixes.iter().any(|dir| folded.starts_with(dir)) {
            return Some(false);
        }
        (!self.rules.select(path, false).included).then_some(true)
    }
}

#[cfg(test)]
impl FileSelection {
    pub(crate) fn reopen(&self) -> Self {
        Self {
            rules: self.rules.clone(),
            prefixes: OnceCell::new(),
        }
    }
}

use std::{cell::OnceCell, rc::Rc};
use sync_rules::{Exclusion, PathRules, matches_pattern, path_alias_key};

struct AliasRules {
    prefixes: Vec<String>,
    patterns: Vec<String>,
}

pub struct FileSelection {
    pub rules: Rc<PathRules>,
    aliases: OnceCell<AliasRules>,
}

impl FileSelection {
    pub fn new(rules: PathRules) -> Self {
        Self {
            rules: Rc::new(rules),
            aliases: OnceCell::new(),
        }
    }

    pub(crate) fn excludes_upload(&self, path: &str, deferred: bool) -> bool {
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
        Ok(Exclusion::Storage(!current()?.rules.included(&stored)))
    }

    /// None requires looking up the actual spelling on disk and checking it
    /// against the rules in effect when the lookup completes.
    pub(super) fn alias_exclusion(&self, path: &str) -> Option<bool> {
        let files = &self.rules.file_rules;
        if files.excluded_folders.is_empty() && files.excluded_patterns.is_empty() {
            return Some(false);
        }
        let aliases = self.aliases.get_or_init(|| AliasRules {
            prefixes: files
                .excluded_folders
                .iter()
                .map(|dir| path_alias_key(dir) + "/")
                .collect(),
            patterns: files
                .excluded_patterns
                .iter()
                .map(|pattern| path_alias_key(pattern))
                .collect(),
        });
        let folded = path_alias_key(path);
        let candidate = aliases.prefixes.iter().any(|dir| folded.starts_with(dir))
            || aliases
                .patterns
                .iter()
                .any(|pattern| possible_pattern_alias(&folded, pattern));
        if !candidate {
            return Some(false);
        }
        (!self.rules.included(path)).then_some(true)
    }
}

/// Both arguments are alias keys. A glob can span characters that compose under
/// NFC or change width under lowercasing, so only reject Unicode candidates at
/// stable boundaries (whole directories and literal ASCII extensions).
fn possible_pattern_alias(path: &str, pattern: &str) -> bool {
    let Some(wildcard) = pattern.find(['*', '?']) else {
        return matches_pattern(path, pattern);
    };
    if path.is_ascii() && pattern.is_ascii() {
        return matches_pattern(path, pattern);
    }
    if let Some((parent, _)) = pattern[..wildcard].rsplit_once('/')
        && !parent.is_empty()
        && !path
            .strip_prefix(parent)
            .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
    {
        return false;
    }
    if let Some((_, ext)) = pattern.rsplit_once('.')
        && ext.is_ascii()
        && !ext.contains(['*', '?', '/'])
    {
        return path
            .rsplit_once('.')
            .is_some_and(|(_, actual)| actual == ext);
    }
    true
}

#[cfg(test)]
impl FileSelection {
    pub(crate) fn reopen(&self) -> Self {
        Self {
            rules: self.rules.clone(),
            aliases: OnceCell::new(),
        }
    }
}

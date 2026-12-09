use crate::rules::PathRules;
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

    /// None requires looking up the actual spelling on disk and checking it
    /// against the rules in effect when the lookup completes.
    pub fn alias_exclusion(&self, path: &str, fold: impl Fn(&str) -> String) -> Option<bool> {
        let prefixes = self.prefixes.get_or_init(|| {
            self.rules
                .file_rules
                .excluded_folders
                .iter()
                .map(|dir| fold(dir) + "/")
                .collect()
        });
        if prefixes.is_empty() {
            return Some(false);
        }
        let folded = fold(path);
        if !prefixes.iter().any(|dir| folded.starts_with(dir)) {
            return Some(false);
        }
        (!self.rules.select(path, false).included).then_some(true)
    }
}

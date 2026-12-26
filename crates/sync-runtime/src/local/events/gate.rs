use std::{cell::RefCell, collections::HashMap};

/// One gate per runtime. A pull and a config restore can hold the same path.
#[derive(Default)]
pub struct EventGate(RefCell<HashMap<String, usize>>);

impl EventGate {
    pub(crate) fn contains(&self, path: &str) -> bool {
        self.0.borrow().contains_key(path)
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.0.borrow().is_empty()
    }

    pub(crate) fn hold<'a>(&'a self, paths: impl IntoIterator<Item = &'a str>) -> impl Drop + 'a {
        let paths: Vec<_> = paths
            .into_iter()
            .filter(|p| !sync_platform::trim_js(p).is_empty())
            .collect();
        let mut counts = self.0.borrow_mut();
        for &path in &paths {
            *counts.entry(path.into()).or_default() += 1;
        }
        Hold { gate: self, paths }
    }
}

struct Hold<'a> {
    gate: &'a EventGate,
    paths: Vec<&'a str>,
}

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        let mut counts = self.gate.0.borrow_mut();
        for &path in &self.paths {
            let count = counts.get_mut(path).expect("held path");
            *count -= 1;
            if *count == 0 {
                counts.remove(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    #[test]
    fn overlapping_writes_release_only_their_own_paths_on_cancellation() {
        let gate = EventGate::default();
        let first = gate.hold(["a", "b", "a", " "]);
        let mut pending = Box::pin(async {
            let _hold = gate.hold(["b", "c"]);
            std::future::pending::<()>().await
        });
        assert!(pending.as_mut().now_or_never().is_none());
        assert!(gate.contains("a"));
        assert!(!gate.contains(" "));
        drop(first);
        assert!(!gate.contains("a"));
        assert!(gate.contains("b"));
        assert!(gate.contains("c"));
        drop(pending);
        assert!(gate.is_empty());
    }
}

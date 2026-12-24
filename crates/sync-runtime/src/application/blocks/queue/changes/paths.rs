//! Names touched by a single change. The authenticated path on the remote
//! row is retained even when publication uses a different local spelling.
use super::Plan;
use crate::coordinator::Resources;
use sync_content::v3::Id;
use sync_vault_store::StateRow;

pub(super) struct Paths {
    pub base: String,
    pub source: String,
    pub target: String,
    pub keep_name: bool,
}

impl Paths {
    pub fn new(state: &StateRow, remote: &str, deleted: bool, plan: &Plan) -> Self {
        let base = state.base.path.as_deref().unwrap_or(remote).to_owned();
        let source = state
            .local
            .as_ref()
            .and_then(|l| l.path.clone())
            .unwrap_or_else(|| base.clone());
        // A tombstone can follow an unseen rename. Its final spelling may
        // already belong to another entry. Only touch the installed source.
        let target = if deleted {
            source.clone()
        } else {
            remote.to_owned()
        };
        let keep_name = plan.keeps_local_name(&base, &source, &target);
        Self {
            base,
            source,
            target,
            keep_name,
        }
    }

    pub fn moved(&self) -> bool {
        self.base != self.source || self.base != self.target
    }

    pub fn install(&self) -> &str {
        if self.keep_name {
            &self.source
        } else {
            &self.target
        }
    }

    pub fn owned(&self) -> [&str; 3] {
        [&self.base, &self.source, &self.target]
    }

    /// Lock the potential conflict copy too, but check its ownership
    /// separately from the entry being moved.
    pub fn resources(&self, entry: &str, conflict: Option<(Id, &str)>) -> Resources {
        let mut resources = Resources {
            entries: vec![entry.into()],
            paths: vec![self.source.clone()],
        };
        for name in [&self.base, &self.target] {
            if !resources.paths.contains(name) {
                resources.paths.push(name.clone());
            }
        }
        if let Some((id, name)) = conflict {
            resources.entries.push(id.to_string());
            resources.paths.push(name.into());
        }
        resources
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_vault_store::Record;

    fn state(source: &str) -> StateRow {
        Record {
            base_path: Some("base.md".into()),
            local_known: true,
            local_deleted: false,
            local_path: Some(source.into()),
            ..Record::empty("entry".into())
        }
        .state()
    }

    #[test]
    fn only_a_local_rename_redirects_an_incoming_replacement() {
        let local = state("local.md");
        let paths = Paths::new(&local, "base.md", false, &Plan::ReplaceMoved);
        assert_eq!(paths.install(), "local.md");
        assert_eq!(
            paths.resources("entry", None).paths,
            ["local.md", "base.md"]
        );
        let paths = Paths::new(&local, "remote.md", false, &Plan::ReplaceMoved);
        assert_eq!(paths.install(), "remote.md");
        assert_eq!(
            paths.resources("entry", None).paths,
            ["local.md", "base.md", "remote.md"]
        );

        let same = Paths::new(&state("base.md"), "base.md", false, &Plan::KeepName);
        assert!(!same.moved());
        assert!(!same.keep_name);
        assert_eq!(same.resources("entry", None).paths, ["base.md"]);
    }

    #[test]
    fn a_pending_delete_locks_the_base_and_only_a_live_destination() {
        let mut state = state("base.md");
        let local = state.local.as_mut().unwrap();
        local.deleted = true;
        local.path = None;
        let plan = Plan::Acknowledge { same: false };

        let deleted = Paths::new(&state, "other.md", true, &plan);
        assert!(!deleted.moved());
        assert!(!plan.replaces_content(true));
        assert_eq!(deleted.resources("entry", None).paths, ["base.md"]);

        let live = Paths::new(&state, "other.md", false, &plan);
        assert!(live.moved());
        assert!(plan.replaces_content(false));
        assert_eq!(live.install(), "other.md");
        assert_eq!(live.resources("entry", None).paths, ["base.md", "other.md"]);
    }

    #[test]
    fn a_tombstone_cannot_claim_the_remote_name_or_the_conflict_copy() {
        let state = state("local.md");
        let name = "conflict.md";
        let copy: Id = "00000000-0000-4000-8000-000000000003".parse().unwrap();
        let paths = Paths::new(
            &state,
            "reused.md",
            true,
            &Plan::Conflict {
                copy: name.into(),
                merge: None,
            },
        );
        assert_eq!(paths.install(), "local.md");
        assert_eq!(paths.owned(), ["base.md", "local.md", "local.md"]);
        let resources = paths.resources(&state.entry_id, Some((copy, name)));
        assert_eq!(resources.paths, ["local.md", "base.md", name]);
        assert_eq!(resources.entries, [state.entry_id, copy.to_string()]);
    }
}

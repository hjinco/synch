//! Names touched by a single change. The authenticated path on the remote
//! row is retained even when publication uses a different local spelling.
use super::Plan;
use crate::execution::coordinator::Resources;
use sync_content::v3::Id;
pub(super) use sync_core::planner::paths::Paths;
use sync_core::planner::{
    Planner,
    paths::{Names, Placement},
};
use sync_merge::MergeStrategy;
use sync_vault_store::StateRow;

pub(super) fn place(
    state: &StateRow,
    remote: &str,
    deleted: bool,
    plan: Plan,
    conflict_name: impl FnOnce() -> Option<String>,
) -> Result<Placement<MergeStrategy>, &'static str> {
    Planner::place(
        Names {
            base: state.base.path.as_deref(),
            local: state.local.as_ref().and_then(|l| l.path.as_deref()),
            remote,
            deleted,
        },
        plan,
        conflict_name,
    )
    .ok_or("Missing conflict path")
}

pub(super) fn resources(paths: &Paths, entry: &str, conflict: Option<(Id, &str)>) -> Resources {
    let mut entries = vec![entry.into()];
    if let Some((id, _)) = conflict {
        entries.push(id.to_string());
    }
    Resources {
        entries,
        paths: paths.locks(conflict.map(|(_, name)| name)),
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

    fn ordinary(state: &StateRow, path: &str, deleted: bool, plan: Plan) -> Paths {
        place(state, path, deleted, plan, || unreachable!())
            .unwrap()
            .paths
    }

    #[test]
    fn only_a_local_rename_redirects_an_incoming_replacement() {
        let local = state("local.md");
        let paths = ordinary(&local, "base.md", false, Plan::ReplaceMoved);
        assert_eq!(paths.install(), "local.md");
        assert_eq!(
            resources(&paths, "entry", None).paths,
            ["local.md", "base.md"]
        );
        let paths = ordinary(&local, "remote.md", false, Plan::ReplaceMoved);
        assert_eq!(paths.install(), "remote.md");
        assert_eq!(
            resources(&paths, "entry", None).paths,
            ["local.md", "base.md", "remote.md"]
        );

        let same = ordinary(&state("base.md"), "base.md", false, Plan::KeepName);
        assert!(!same.moved());
        assert!(!same.keep_name);
        assert_eq!(resources(&same, "entry", None).paths, ["base.md"]);
    }

    #[test]
    fn a_pending_delete_locks_the_base_and_only_a_live_destination() {
        let mut state = state("base.md");
        let local = state.local.as_mut().unwrap();
        local.deleted = true;
        local.path = None;
        let plan = Plan::Acknowledge { same: false };

        let deleted = ordinary(&state, "other.md", true, plan);
        assert!(!deleted.moved());
        assert!(!plan.replaces_content(true));
        assert_eq!(resources(&deleted, "entry", None).paths, ["base.md"]);

        let live = ordinary(&state, "other.md", false, plan);
        assert!(live.moved());
        assert!(plan.replaces_content(false));
        assert_eq!(live.install(), "other.md");
        assert_eq!(
            resources(&live, "entry", None).paths,
            ["base.md", "other.md"]
        );
    }

    #[test]
    fn a_tombstone_cannot_claim_the_remote_name_or_the_conflict_copy() {
        let state = state("local.md");
        let name = "conflict.md";
        let copy: Id = "00000000-0000-4000-8000-000000000003".parse().unwrap();
        let placement = place(
            &state,
            "reused.md",
            true,
            Plan::Conflict { merge: None },
            || Some(name.to_owned()),
        )
        .unwrap();
        assert_eq!(placement.copy.as_deref(), Some(name));
        let paths = placement.paths;
        assert_eq!(paths.install(), "local.md");
        assert_eq!(paths.owned(), ["base.md", "local.md", "local.md"]);
        let resources = resources(&paths, &state.entry_id, Some((copy, name)));
        assert_eq!(resources.paths, ["local.md", "base.md", name]);
        assert_eq!(resources.entries, [state.entry_id, copy.to_string()]);
    }
}

use super::*;
use crate::local_fixture::{pending, row};
use sync_content::Operation;
use sync_vault_store::{Dirty, Plan};

fn renamed(id: &str) -> Entry {
    Entry {
        entry_id: id.into(),
        local: Some(row(id, &format!("old-{id}.md"), None)),
        remote: Some(row(id, &format!("remote-{id}.md"), Some(2))),
        dirty: None,
        base_is_v3: false,
        delete_path: None,
    }
}

#[test]
fn a_new_edit_joins_the_restored_owners_and_supersedes_its_cancellation() {
    let mut changes = Changes::default();
    let mut a = renamed("a");
    changes.cancel_delete(&a);
    changes.cancel_delete(&renamed("untouched"));
    changes.restore(&mut a, Some(row("a", "remote-a.md", None)));
    changes.push(Update {
        entry_id: "ordinary".into(),
        local: Some(row("ordinary", "other.md", None)),
        ..Default::default()
    });
    changes.push(Update {
        entry_id: "a".into(),
        local: Some(row("a", "new.md", None)),
        dirty: Some(Dirty {
            pending: pending(Operation::Upsert, "sealed"),
            mutation_id: "fresh".into(),
            base_v3: None,
            base_blob_id: Some("base".into()),
            base_hash: Some("hash".into()),
            created_at: 3.,
            blocked: None,
        }),
        require_base_blob: Some(true),
        ..Default::default()
    });

    let plan = changes.plan(&[a, renamed("ordinary"), renamed("untouched")]);
    assert_eq!(
        plan.canceled,
        [("untouched".into(), "remote-untouched.md".into())]
    );
    let ids: HashSet<_> = plan.resources.entries.iter().map(String::as_str).collect();
    assert_eq!(ids, HashSet::from(["a", "ordinary"]));
    let paths: HashSet<_> = plan.resources.paths.iter().map(String::as_str).collect();
    assert_eq!(
        paths,
        HashSet::from([
            "old-a.md",
            "remote-a.md",
            "new.md",
            "old-ordinary.md",
            "remote-ordinary.md",
            "other.md"
        ])
    );
    let mut batches = plan.batches.into_iter();
    let restored = Plan::new(batches.next().unwrap());
    assert_eq!(restored.reads().blobs, ["base"]);
    let writes = restored
        .decide(vec![vec![]], vec![Some("hash".into())])
        .unwrap()
        .unwrap();
    assert_eq!(writes.put[0].pending_mutation_id.as_deref(), Some("fresh"));
    assert_eq!(writes.put[0].local_path.as_deref(), Some("new.md"));
    let Some(Op::Reconcile(ordinary)) = batches.next() else {
        panic!("missing ordinary batch")
    };
    assert_eq!(ordinary.len(), 1);
    assert_eq!(ordinary[0].entry_id, "ordinary");
    assert!(batches.next().is_none());
}

#[test]
fn forgetting_a_restored_owner_keeps_the_lock_but_drops_the_baseline() {
    let mut changes = Changes::default();
    let mut a = renamed("a");
    changes.restore(&mut a, Some(row("a", "remote-a.md", None)));
    changes.forget_local(&a);
    let plan = changes.plan(&[]);
    assert_eq!(plan.resources.entries, ["a"]);
    assert!(plan.resources.paths.iter().any(|p| p == "old-a.md"));
    assert!(plan.resources.paths.iter().any(|p| p == "remote-a.md"));
    assert_eq!(plan.clear_local, ["a"]);
    let [Op::Reconcile(rows)] = plan.batches.as_slice() else {
        panic!("expected one clear")
    };
    assert_eq!(rows.len(), 1);
    assert!(rows[0].clear_dirty);
    assert!(rows[0].local.is_none());
}

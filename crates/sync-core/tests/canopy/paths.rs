use super::cases::Random;
use std::collections::BTreeSet;
use sync_core::{
    incoming::Plan,
    planner::{
        Planner,
        paths::{Names, Window},
    },
};

// A slow directory-component oracle independent of the indexed prefix search.
// "a/b" is a parent of "a/b/c", but not of "a/b2". Hosts supply alias keys.
fn touches(a: &str, b: &str) -> bool {
    a.split('/').zip(b.split('/')).all(|(x, y)| x == y)
}

fn name(rng: &mut Random) -> String {
    let parts = ["a", "a1", "b", "b2", "폴더", "메모.md"];
    (0..1 + rng.pick(4))
        .map(|_| parts[rng.pick(parts.len())])
        .collect::<Vec<_>>()
        .join("/")
}

#[test]
fn generated_windows_do_not_admit_aliases_or_leak_partial_reservations() {
    for seed in super::seeds(128) {
        let mut rng = Random::new(seed);
        let mut window = Window::default();
        let mut entries = BTreeSet::new();
        let mut names = Vec::<String>::new();
        for _ in 0..48 {
            let entry = rng.pick(24);
            let source = name(&mut rng);
            let target = (rng.pick(2) == 0).then(|| name(&mut rng));
            let allowed = !entries.contains(&entry)
                && !names.iter().any(|other| touches(other, &source))
                && target.as_ref().is_none_or(|to| {
                    !touches(to, &source) && !names.iter().any(|other| touches(other, to))
                });
            assert_eq!(
                window.reserve(entry, source.clone(), target.clone()),
                allowed,
                "seed {seed}, {entry}: {source} -> {target:?}"
            );
            if allowed {
                entries.insert(entry);
                names.push(source);
                names.extend(target);
            }
        }
    }
}

#[test]
fn generated_placements_lock_sources_and_protect_reused_tombstone_names() {
    for seed in super::seeds(512) {
        let mut rng = Random::new(seed);
        let base = name(&mut rng);
        let local = name(&mut rng);
        let remote = name(&mut rng);
        let deleted = rng.pick(2) == 0;
        let conflict = rng.pick(2) == 0;
        let plan = if conflict {
            Plan::<()>::Conflict { merge: None }
        } else {
            Plan::ReplaceMoved
        };
        let names = Names {
            base: Some(&base),
            local: Some(&local),
            remote: &remote,
            deleted,
        };
        let p = Planner::place(names, plan, || Some("conflict".to_owned())).unwrap();
        let install = if deleted || (!conflict && base == remote) {
            &local
        } else {
            &remote
        };
        assert_eq!(p.paths.install(), install, "seed {seed}");
        let mut needed = BTreeSet::from([base, local]);
        if !deleted {
            needed.insert(remote);
        }
        if conflict {
            needed.insert("conflict".to_owned());
        }
        let locks = p.paths.locks(p.copy.as_deref());
        assert_eq!(locks.len(), needed.len());
        assert_eq!(
            locks.into_iter().collect::<BTreeSet<_>>(),
            needed,
            "seed {seed}"
        );
    }
}

use super::{Planner, moved, plan};
use sync_core::planner::index::{Component, Invalid, Key, Names};

#[derive(Clone, PartialEq, Eq, Debug)]
struct Row {
    id: String,
    target: String,
    version: usize,
}

impl Row {
    fn new(id: usize, to: usize) -> Self {
        Self {
            id: id.to_string(),
            target: to.to_string(),
            version: 1,
        }
    }
    fn names(&self) -> Names<'_> {
        Names {
            entry: &self.id,
            local: Some(&self.id),
            remote: Some(&self.target),
        }
    }
}

fn find(rows: &[Row], key: &Key) -> Vec<Row> {
    rows.iter()
        .filter(|row| match key {
            Key::Entry(name) | Key::Local(name) => row.id == *name,
            Key::Remote(name) => row.target == *name,
        })
        .cloned()
        .collect()
}

fn discover(rows: &[Row], limit: usize) -> Component<Row> {
    let mut search = Planner::affected(["1".into()], &["1", "1"], Row::names);
    loop {
        let keys: Vec<_> = search.next(limit).cloned().collect();
        if keys.is_empty() {
            break;
        }
        assert!(keys.len() <= limit);
        let data = keys.iter().map(|key| find(rows, key)).collect();
        search = search.observed(&keys, data).unwrap();
    }
    search.finish().unwrap()
}

#[test]
fn indexed_plans_equal_complete_plans_across_page_boundaries() {
    for closed in [true, false] {
        let mut rows: Vec<_> = (1..=120)
            .map(|n| Row::new(n, if closed && n == 120 { 1 } else { n + 1 }))
            .collect();
        let project = |r: &Row| moved(r.id.parse().unwrap(), r.target.parse().unwrap());
        let mut expected = Planner::new(rows.iter().map(project)).unwrap();
        let batch = plan(&mut expected);
        rows.extend((200..1000).map(|n| Row::new(n, n)));
        for limit in [1, 2, 100] {
            rows.reverse();
            let scope = discover(&rows, limit);
            assert!(scope.keys().all(|key| match key {
                Key::Entry(id) => id == "1",
                Key::Local(path) | Key::Remote(path) => path.parse::<u32>().unwrap() <= 121,
            }));
            let mut p = scope.planner(|row| Ok(project(row))).unwrap();
            assert_eq!(batch, plan(&mut p));
            assert_eq!(p, expected);
        }
    }
}

#[test]
fn a_mixed_snapshot_or_incomplete_owner_set_cannot_issue_work() {
    let first = || Planner::affected(["1".into()], &[], Row::names);
    let id = Key::Entry("1".into());
    let local = Key::Local("1".into());
    let row = Row::new(1, 2);
    let started = || {
        first()
            .observed(std::slice::from_ref(&id), vec![vec![row.clone()]])
            .unwrap()
    };
    assert!(matches!(started().finish(), Err(Invalid::Incomplete)));
    assert!(matches!(
        started().observed(&[Key::Remote("3".into())], vec![vec![]]),
        Err(Invalid::Mismatch)
    ));
    assert!(matches!(
        started().observed(std::slice::from_ref(&local), vec![]),
        Err(Invalid::Incomplete)
    ));
    let mut changed = row.clone();
    changed.version += 1;
    assert!(matches!(
        started().observed(std::slice::from_ref(&local), vec![vec![changed.clone()]]),
        Err(Invalid::Changed)
    ));
    assert!(matches!(
        started().observed(
            std::slice::from_ref(&local),
            vec![vec![row.clone(), row.clone()]]
        ),
        Err(Invalid::Mismatch)
    ));
    let keys: Vec<_> = started().next(8).cloned().collect();
    let data = keys.iter().map(|_| vec![]).collect();
    assert!(matches!(
        started().observed(&keys, data).unwrap().finish(),
        Err(Invalid::Changed)
    ));
    let closed = discover(std::slice::from_ref(&row), 1);
    assert!(closed.unchanged(&id, std::slice::from_ref(&row)));
    assert!(!closed.unchanged(&id, &[changed]));
    assert!(!closed.unchanged(&Key::Local("2".into()), &[Row::new(2, 3)]));
    assert!(!closed.unchanged(&Key::Local("not-loaded".into()), &[]));
}

#[test]
fn group_preimages_need_one_lookup_per_side_and_name() {
    // All entries were already read by ID across several pending pages.
    // Discover the index obligations once, even for a large rotation.
    let count = 205;
    let rows: Vec<_> = (1..=count).map(|id| Row::new(id, id % count + 1)).collect();
    let mut search = Planner::affected(rows.iter().map(|r| r.id.clone()), &[], Row::names);
    let mut requests = 0;
    let mut pages = 0;
    loop {
        let keys: Vec<_> = search.next(100).cloned().collect();
        if keys.is_empty() {
            break;
        }
        requests += keys.iter().filter(|k| !matches!(k, Key::Entry(_))).count();
        pages += 1;
        let page = keys.iter().map(|key| find(&rows, key)).collect();
        search = search.observed(&keys, page).unwrap();
    }
    assert_eq!(requests, count * 2);
    assert_eq!(pages, (count * 3).div_ceil(100));
    assert!(search.finish().is_ok());
}

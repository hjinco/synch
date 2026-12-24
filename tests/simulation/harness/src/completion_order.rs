//! Execute the same independent publications through the actual runtime and
//! Bun server. Only vary ticket selection after all peers share a checkpoint.
use super::World;
use std::{
    cell::Cell,
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};
use sync_simulation_host::{
    Result,
    replay::events::{Event, Recording, Status, Work},
    trace::Kind,
};

#[derive(Debug, PartialEq, Eq)]
struct State {
    files: BTreeMap<String, Vec<u8>>,
    ids: BTreeMap<String, String>,
    writes: (u64, usize, usize),
}

fn exercise(priority: [u64; 3]) -> Result<State> {
    let enabled = Rc::new(Cell::new(false));
    let active = enabled.clone();
    let log = Recording::default();
    let tickets = log.clone();
    let choose = move |ready: &[u64]| {
        if !active.get() {
            return ready[0];
        }
        *ready
            .iter()
            .min_by_key(|&&id| {
                let peer = tickets.ticket_peer(id).unwrap();
                priority
                    .iter()
                    .position(|p| *p == peer)
                    .unwrap_or(priority.len())
            })
            .unwrap()
    };
    let mut world = World::controlled(3, choose, None, Some(log.clone()))?;
    let paths = ["notes/a.md", "inbox/b.md", "archive/c.md"];
    let mut files = BTreeMap::new();
    for path in paths {
        let bytes = format!("original {path}").into_bytes();
        world.write(0, path, bytes.clone())?;
        files.insert(path.to_owned(), bytes);
    }
    world.push(0)?;
    world.pull_all()?;
    let mut ids = world.expect_snapshot(&files)?;
    let initial = world.cursor();

    // All three edits are already queued when scheduling begins. Compare
    // actual acknowledgements, not merely the first and last chosen ticket.
    for (peer, path) in paths.into_iter().enumerate() {
        let bytes = format!("saved on {peer}").into_bytes();
        world.write(peer, path, bytes.clone())?;
        files.insert(path.to_owned(), bytes);
    }
    enabled.set(true);
    world.push_all()?;
    world.pull_all()?;
    assert_eq!(world.expect_snapshot(&files)?, ids);
    let after_edits = world.cursor();
    assert_eq!(after_edits, initial + 3);

    let moved = "archive/b.md";
    world.write(0, paths[0], b"another save".to_vec())?;
    *files.get_mut(paths[0]).unwrap() = b"another save".to_vec();
    world.rename(1, paths[1], moved)?;
    let original = files.remove(paths[1]).unwrap();
    files.insert(moved.into(), original);
    let history = ids.remove(paths[1]).unwrap();
    ids.insert(moved.into(), history);
    world.delete(2, paths[2])?;
    files.remove(paths[2]);
    ids.remove(paths[2]);
    world.push_all()?;
    world.pull_all()?;
    assert_eq!(world.cursor(), after_edits + 3);
    assert_eq!(world.stale_rejections(), 0);
    assert!(world.cursors_aligned());
    assert_eq!(world.expect_snapshot(&files)?, ids);
    let writes = world.writes();
    world.reopen(1)?;
    assert_eq!(world.expect_stable()?, ids);
    assert_eq!(world.writes(), writes);
    drop(world);

    let events = log.take();
    assert_eq!(completion_order(&events, initial, after_edits), priority);
    assert_eq!(completion_order(&events, after_edits, writes.0), priority);
    Ok(State { files, ids, writes })
}

fn completion_order(events: &[Event], start: u64, end: u64) -> Vec<u64> {
    let edits: BTreeSet<_> = events
        .iter()
        .filter_map(|event| match event {
            Event::Commit {
                operation,
                server_cursor,
                ..
            } if *server_cursor > start && *server_cursor <= end => Some(*operation),
            _ => None,
        })
        .collect();
    events
        .iter()
        .filter_map(|event| {
            let Event::Finished(id, Status::Complete) = *event else {
                return None;
            };
            if !edits.contains(&id) {
                return None;
            }
            let Event::Queued {
                peer,
                work: Work::Operation(Kind::Commit),
            } = events[id]
            else {
                panic!("lost publication");
            };
            Some(peer)
        })
        .collect()
}

#[test]
fn different_commit_completion_orders_preserve_three_independent_histories() -> Result<()> {
    let reference = exercise([1, 2, 3])?;
    for priority in [[1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]] {
        assert_eq!(reference, exercise(priority)?, "priority {priority:?}");
    }
    Ok(())
}

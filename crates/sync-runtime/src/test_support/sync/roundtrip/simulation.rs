//! Each writer owns its private folder. All writers also edit the same binary
//! offline. The first commit wins that path and each other version must survive
//! in exactly one conflict copy on its author's device.
use super::*;
use convergence::{converge, pick};
use std::collections::BTreeMap;

#[test]
fn seeded_conflicts_survive_crashes_and_reconnects() {
    let first = std::env::var("SYNCH_TEST_SEED").map_or(1, |s| s.parse::<u32>().unwrap());
    let count = std::env::var("SYNCH_TEST_SEEDS").map_or(8, |s| s.parse::<u32>().unwrap());
    assert!(first > 0 && count > 0);
    for offset in 0..count {
        let seed = first.checked_add(offset).unwrap();
        eprintln!(
            "Replay with SYNCH_TEST_SEED={seed} SYNCH_TEST_SEEDS=1 cargo test -p sync-runtime seeded_conflicts"
        );
        crate::test_support::run_ready(simulate(seed));
    }
}

async fn simulate(mut rng: u32) {
    let names = ["a", "b", "c", "d", "e"];
    let n = 2 + pick(&mut rng, 4);
    let remote = Rc::new(Remote::default());
    remote.page_limit.set(Some(1 + pick(&mut rng, 3)));
    remote.reverse_replies.set(pick(&mut rng, 2) == 1);
    let mut devices: Vec<_> = names[..n]
        .iter()
        .map(|name| Device::new(name, &remote))
        .collect();
    let mut expected = BTreeMap::from([(PATH.to_owned(), "base".to_owned())]);
    let mut copies: Vec<_> = (0..n).map(|_| Copies::default()).collect();
    devices[0].publish(PATH, "base").await;
    converge(devices.iter().collect::<Vec<_>>(), &expected).await;

    for round in 0..3 {
        edit_private_files(&mut devices, &mut expected, &mut rng, round).await;
        let mut order: Vec<_> = (0..n).collect();
        for i in (1..n).rev() {
            order.swap(i, pick(&mut rng, i + 1));
        }
        let winner = order[0];
        for (i, d) in devices.iter_mut().enumerate() {
            let body = format!("offline {round}/{i}");
            d.edit(PATH, &body).await;
            if i == winner {
                expected.insert(PATH.into(), body);
            } else {
                copies[i].offline.push(body);
            }
        }
        let point = [Point::ServerCommitted, Point::PushStored][pick(&mut rng, 2)];
        eprintln!("round {round} reconnect {order:?}, interrupt first push at {point:?}");
        devices[winner].crash_at(point, 1, async |d| d.push().await.map(drop));
        devices[winner].push().await.unwrap();
        let interrupted = order[1];
        let point = [
            Point::JournalSaved,
            Point::FileWritten,
            Point::BeforeCheckpoint,
        ][pick(&mut rng, 3)];
        eprintln!("interrupt pull on {interrupted} at {point:?}");
        devices[interrupted].crash_at(point, 1, async |d| d.pull(PullMode::Scheduled).await);
        copies[interrupted].remember_interruption(&devices[interrupted]);
        converge(
            order.iter().map(|&i| &devices[i]).collect::<Vec<_>>(),
            &expected,
        )
        .await;
        for (i, d) in devices.iter().enumerate() {
            copies[i].check(d, round, i);
        }
    }
}

async fn edit_private_files(
    devices: &mut [Device],
    expected: &mut BTreeMap<String, String>,
    rng: &mut u32,
    round: usize,
) {
    let n = devices.len();
    for step in 0..n * 2 {
        let i = pick(rng, n);
        let d = &mut devices[i];
        let slot = pick(rng, 2);
        let path = format!("{i}/{slot}.md");
        let other = format!("{i}/{}.md", 1 - slot);
        match pick(rng, 4) {
            0 if expected.contains_key(&path) => {
                eprintln!("{round}/{step} remove {path}");
                d.remove(&path).await;
                expected.remove(&path);
            }
            1 if expected.contains_key(&path) && !expected.contains_key(&other) => {
                eprintln!("{round}/{step} rename {path} -> {other}");
                d.rename(&path, &other).await;
                let body = expected.remove(&path).unwrap();
                expected.insert(other, body);
            }
            _ => {
                eprintln!("{round}/{step} edit {path}");
                let body = format!("편집 {round}/{step}");
                d.edit(&path, &body).await;
                expected.insert(path, body);
            }
        }
        match pick(rng, 4) {
            0 => {
                eprintln!("reopen {i}");
                d.crash_and_reopen();
            }
            1 => {
                eprintln!("sync {i}");
                d.sync().await.unwrap();
            }
            _ => (),
        }
    }
}

#[derive(Default)]
struct Copies {
    offline: Vec<String>,
    possible_backups: HashSet<(String, String)>,
    saved: BTreeMap<String, Vec<u8>>,
}

impl Copies {
    // A remote move can release the original path before installing new
    // bytes. A fresh scan may preserve those unclaimed bytes as a backup.
    fn remember_interruption(&mut self, d: &Device) {
        for (path, bytes) in d.disk().writer.files.borrow().iter() {
            if path.ends_with(".md") && crate::rules::conflict_original(path).is_none() {
                self.possible_backups
                    .insert((path.clone(), String::from_utf8(bytes.clone()).unwrap()));
            }
        }
    }

    fn check(&mut self, d: &Device, round: usize, device: usize) {
        let files = d.disk().writer.files.borrow();
        for (path, bytes) in &self.saved {
            assert_eq!(
                files.get(path),
                Some(bytes),
                "lost backup {path} on {device}"
            );
        }
        let mut conflicts = Vec::new();
        for (path, bytes) in files.iter() {
            let Some(original) = crate::rules::conflict_original(path) else {
                continue;
            };
            let body = String::from_utf8(bytes.clone()).unwrap();
            if original == PATH {
                conflicts.push(body);
            } else if !self.saved.contains_key(path) {
                assert!(
                    self.possible_backups.remove(&(original, body)),
                    "unexpected backup {path} on {device}"
                );
            }
            self.saved.insert(path.clone(), bytes.clone());
        }
        self.possible_backups.clear();
        conflicts.sort();
        assert_eq!(conflicts, self.offline, "round {round}, device {device}");
    }
}

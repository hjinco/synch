//! Exercise the public scheduler with independent workers, duplicate and lost
//! replies, journal replay and new versions arriving between admissions.
use super::*;

#[derive(Clone, Debug, PartialEq, Eq)]
struct Trace {
    dispatches: Vec<Vec<Effect>>,
    final_state: Snapshot,
    publications: BTreeMap<EntryId, u64>,
}

fn run(mut seed: u64, ids: [u128; 3]) -> Trace {
    let mut rig = Rig::new(ids);
    let mut workers = Vec::new();
    let mut dispatches = Vec::new();
    let mut accepted = BTreeSet::new();
    let mut publications = BTreeMap::<EntryId, u64>::new();
    for tick in 1..=180 {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        let bits = seed >> 32;
        let faults = tick <= 64;
        rig.now = tick;
        if faults && bits.is_multiple_of(13) {
            rig.reopen();
            workers.clear();
        }
        if faults && (tick == 1 || bits % 3 == 1) {
            let id = u128::from((bits >> 8) % 3 + 1);
            rig.local = Namespace::new(
                Side::Local,
                rig.local.bindings().map(|b| {
                    if b.id == EntryId(id) {
                        binding(id, file(id, tick as u8 + 1))
                    } else {
                        b
                    }
                }),
            )
            .unwrap();
            rig.observe(id, Event::LocalChanged);
        }
        for id in ids {
            if rig.engine.entry(EntryId(id)).unwrap().paused() {
                rig.observe(id, Event::Retry);
            }
        }
        rig.limits.workers = ((bits >> 6) % 3 + 1) as u32;
        let batch = rig.round(|e| {
            Some(Quote {
                bytes: 1 + e.token.sequence % 40,
                priority: e.token.entry.0 as u8,
                ..Default::default()
            })
        });
        let scheduled = batch.persisted();
        dispatches.push(
            scheduled
                .iter()
                .flat_map(|c| c.effects.iter().copied())
                .collect(),
        );
        workers.extend(scheduled);
        if workers.is_empty() {
            assert!(rig.engine.settled(), "stalled at {tick}");
            if !faults {
                break;
            }
            continue;
        }
        let command = workers.swap_remove(bits as usize % workers.len());
        let token = command.id();
        let action = command.effects[0].action;
        let outcome = match action {
            Action::Hash | Action::Verify(_) => {
                Outcome::Hashed(rig.local.file(token.entry).unwrap())
            }
            Action::Seal(_) => {
                Outcome::Sealed(Mutation((token.entry.0 << 64) + u128::from(token.sequence)))
            }
            Action::Upload(_) => Outcome::Uploaded,
            Action::Commit(p) => {
                assert!(accepted.insert(p.mutation.0), "duplicate publication");
                rig.remote.apply(command.group.as_ref().unwrap()).unwrap();
                *publications.entry(token.entry).or_default() += 1;
                Outcome::Accepted(p.mutation)
            }
            Action::Resolve(p) if accepted.contains(&p.mutation.0) => Outcome::Accepted(p.mutation),
            // In this synthetic server, a fenced worker without a recorded
            // receipt definitely stopped before publishing.
            Action::Resolve(p) => Outcome::Rejected {
                mutation: p.mutation,
                head: p.edit.base,
                same_root: true,
            },
            other => panic!("unexpected request {other:?}"),
        };
        if faults && bits.is_multiple_of(7) {
            rig.finish(&command, Outcome::Failed);
        } else {
            rig.finish(&command, outcome);
        }
        if bits.is_multiple_of(5) {
            let before = rig.engine.clone();
            rig.finish(&command, outcome);
            assert_eq!(before, rig.engine);
        }
    }
    assert!(rig.engine.settled());
    for id in ids.map(EntryId) {
        let state = rig.engine.entry(id).unwrap();
        assert_eq!(
            state.base().revision,
            1 + publications.get(&id).copied().unwrap_or(0)
        );
        assert_eq!(state.base().content, rig.local.file(id));
        assert_eq!(rig.remote.file(id), rig.local.file(id));
    }
    Trace {
        dispatches,
        final_state: rig.engine.snapshot(),
        publications,
    }
}

#[test]
fn replay_worker_interleavings_and_restarts_independently_of_registration_order() {
    for seed in 1..=64 {
        assert_eq!(run(seed, [1, 2, 3]), run(seed, [3, 1, 2]), "seed={seed}");
    }
}

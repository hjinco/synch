mod cases;
mod index;
mod order;
mod paths;
mod world;

use cases::{Case, Random};

// Local stress runs can increase coverage without weakening the CI corpus.
fn seeds(minimum: u64) -> std::ops::Range<u64> {
    let count = std::env::var("SYNCH_CANOPY_SEEDS")
        .ok()
        .map(|count| {
            count
                .parse::<u64>()
                .expect("SYNCH_CANOPY_SEEDS must be an integer")
        })
        .unwrap_or(minimum);
    0..count.max(minimum)
}

#[test]
fn generated_trees_converge_and_an_offline_peer_catches_up() {
    for seed in seeds(256) {
        eprintln!("seed {seed}");
        let case = Case::generate(seed);
        let mut rng = Random::new(seed ^ 0xbadc0ffe);
        world::settle(&case, &mut rng, None);
        world::settle(&case.offline_peer(), &mut rng, None);
    }
}

#[test]
fn generated_writes_can_stop_on_either_side_of_a_restart() {
    use sync_core::namespace::Side;
    for side in [Side::Local, Side::Remote] {
        let mut interrupted = 0;
        for seed in seeds(128) {
            eprintln!("restart seed {seed}, {side:?}");
            let case = Case::generate(seed);
            let run = |applied| {
                world::settle(
                    &case,
                    &mut Random::new(seed ^ 0x2e71),
                    Some((side, applied)),
                )
            };
            let before = run(false);
            assert_eq!(before, run(true));
            interrupted += usize::from(before);
        }
        assert!(interrupted > 0, "no {side:?} journal was exercised");
    }
}

//! Open the generated three-tree snapshots through the same bounded
//! identity and owner reads as the runtime, including negative reads.
use super::{Case, Random, seeds, world};
use sync_core::{
    EntryId, File, Head, Observation,
    planner::{
        Planner,
        index::{Key, Names},
        state::{Image, Revision, View},
    },
};

#[derive(Clone, PartialEq)]
struct Row {
    entry: String,
    local: Option<String>,
    remote: Option<String>,
    snapshot: (EntryId, Observation),
}

impl Row {
    fn from_snapshot((id, obs): (EntryId, Observation)) -> Self {
        let key = |file: File| file.path.0.to_string();
        Self {
            entry: id.0.to_string(),
            local: obs.local.map(key),
            remote: obs.remote.content.map(key),
            snapshot: (id, obs),
        }
    }

    fn names(&self) -> Names<'_> {
        Names {
            entry: &self.entry,
            local: self.local.as_deref(),
            remote: self.remote.as_deref(),
        }
    }

    fn matches(&self, key: &Key) -> bool {
        match key {
            Key::Entry(name) => self.entry == *name,
            Key::Local(name) => self.local.as_ref() == Some(name),
            Key::Remote(name) => self.remote.as_ref() == Some(name),
        }
    }

    fn project(&self) -> Result<(EntryId, Observation), sync_core::scheduler::Error> {
        let (id, obs) = self.snapshot;
        let image = |f: Option<File>| f.map_or(Image::Deleted, Image::File);
        let head = |h: Head| {
            (h != Head::NEW).then_some(Revision {
                revision: h.revision,
                image: image(h.content),
            })
        };
        let view = View {
            base: head(obs.base),
            local: Some(image(obs.local)),
            remote: head(obs.remote),
            same_root: obs.same_root,
        };
        if obs.remote == Head::NEW {
            // Absence in an index alone never proves a brand-new identity.
            // Only the generated history supplies that stronger evidence.
            assert!(view.observation(obs.policy).is_err());
            return Ok((id, obs));
        }
        Ok((id, view.observation(obs.policy)?))
    }
}

fn indexed(case: &Case, rng: &mut Random) -> Planner {
    let mut rows: Vec<_> = case.rows.iter().copied().map(Row::from_snapshot).collect();
    rng.shuffle(&mut rows);
    let ids = rows.iter().map(|row| row.entry.clone());
    let mut search = Planner::affected(ids, &["vacant"], Row::names);
    let read = |key: &Key| {
        rows.iter()
            .filter(|row| row.matches(key))
            .cloned()
            .collect()
    };
    loop {
        let mut keys: Vec<_> = search.next(1 + rng.pick(8)).cloned().collect();
        if keys.is_empty() {
            break;
        }
        rng.shuffle(&mut keys);
        let page = keys.iter().map(read).collect();
        search = search.observed(&keys, page).unwrap();
    }
    let snapshot = search.finish().unwrap();
    snapshot.planner(Row::project).unwrap()
}

#[test]
fn bounded_views_produce_the_same_state_and_commands_as_complete_histories() {
    for seed in seeds(256) {
        let mut rng = Random::new(seed ^ 0xb7cf);
        let case = Case::generate(seed);
        for input in [&case, &case.offline_peer()] {
            let mut expected = Planner::new(input.rows.iter().copied()).unwrap();
            let mut actual = indexed(input, &mut rng);
            assert_eq!(actual, expected, "seed {seed}");
            let limits = world::limits(1 + rng.pick(6) as u32);
            assert_eq!(
                world::issue(&mut actual, 1, limits),
                world::issue(&mut expected, 1, limits),
                "seed {seed}"
            );
            assert_eq!(actual, expected, "seed {seed}");
        }
    }
}

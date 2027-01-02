mod admission;
mod claims;
mod recovery;
mod replay;
mod stream;

use std::collections::{BTreeMap, BTreeSet};
use sync_core::namespace::{Blocked, Capture, Namespace, Side};
use sync_core::scheduler::*;
use sync_core::{
    Action, Binding, Digest, Effect, EntryId, Event, File, Head, Mutation, Outcome, PathId, Token,
};

fn file(path: u128, byte: u8) -> File {
    File {
        path: PathId(path),
        digest: Digest([byte; 32]),
    }
}
fn binding(id: u128, file: File) -> Binding {
    Binding {
        id: EntryId(id),
        file,
    }
}
fn head(revision: u64, file: File) -> Head {
    Head {
        revision,
        content: Some(file),
    }
}
fn base(id: u128) -> Head {
    head(1, file(id, 1))
}

struct Rig {
    engine: Scheduler,
    local: Namespace,
    remote: Namespace,
    copies: BTreeMap<Token, Capture>,
    limits: Limits,
    now: u64,
}

impl Rig {
    fn new(ids: impl IntoIterator<Item = u128>) -> Self {
        let mut engine = Scheduler::default();
        let mut bindings = vec![];
        for id in ids {
            engine.track(EntryId(id), base(id)).unwrap();
            bindings.push(binding(id, file(id, 1)));
        }
        Self {
            engine,
            local: Namespace::new(Side::Local, bindings.clone()).unwrap(),
            remote: Namespace::new(Side::Remote, bindings).unwrap(),
            copies: BTreeMap::new(),
            limits: Limits {
                workers: 4,
                cpu: 4,
                transfers: 4,
                bytes: 100,
            },
            now: 0,
        }
    }

    fn observe(&mut self, id: u128, event: Event) {
        self.engine.observe(EntryId(id), event).unwrap();
        self.engine.check().unwrap();
    }

    fn remote(&mut self, id: u128, head: Head) {
        let keep = self
            .remote
            .bindings()
            .filter(|b| b.id != EntryId(id) && Some(b.file.path) != head.content.map(|f| f.path));
        self.remote = Namespace::new(
            Side::Remote,
            keep.chain(head.content.map(|f| binding(id, f))),
        )
        .unwrap();
        self.observe(
            id,
            Event::Remote {
                same_root: true,
                entry: EntryId(id),
                head,
            },
        );
    }

    fn round(&mut self, quote: impl Fn(Effect) -> Option<Quote>) -> Batch {
        self.ranked(quote, Bid::rank)
    }

    fn ranked<K: Ord>(
        &mut self,
        quote: impl Fn(Effect) -> Option<Quote>,
        rank: impl Fn(Bid) -> K,
    ) -> Batch {
        let quotes = self
            .engine
            .ready()
            .filter_map(|e| Some((e.token, quote(e)?)))
            .collect();
        let batch = self
            .engine
            .admit_ranked(
                &Frame {
                    now: self.now,
                    limits: self.limits,
                    local: &self.local,
                    remote: &self.remote,
                    copies: &self.copies,
                    quotes: &quotes,
                },
                rank,
            )
            .unwrap();
        self.engine.check().unwrap();
        batch
    }

    fn run(&mut self) -> Vec<Command> {
        self.round(|_| Some(Quote::default())).persisted()
    }

    fn one(&mut self) -> Command {
        let mut jobs = self.run();
        assert_eq!(jobs.len(), 1);
        jobs.pop().unwrap()
    }

    fn finish(&mut self, work: &Command, outcome: Outcome) -> Vec<Binding> {
        let token = work.id();
        let created = self
            .engine
            .complete(token, &BTreeMap::from([(token, outcome)]))
            .unwrap();
        self.engine.check().unwrap();
        created
    }

    fn advance(&mut self, outcome: Outcome) -> Action {
        let command = self.one();
        self.finish(&command, outcome);
        command.effects[0].action
    }

    fn reopen(&mut self) {
        self.engine = Scheduler::restore(self.engine.snapshot()).unwrap();
        self.engine.check().unwrap();
    }

    fn pending_commit(&mut self) {
        self.observe(1, Event::LocalChanged);
        let draft = file(1, 2);
        self.local = Namespace::new(
            Side::Local,
            self.local.bindings().map(|b| {
                if b.id == EntryId(1) {
                    binding(1, draft)
                } else {
                    b
                }
            }),
        )
        .unwrap();
        self.advance(Outcome::Hashed(draft));
        self.advance(Outcome::Sealed(Mutation(23)));
        self.advance(Outcome::Uploaded);
        self.advance(Outcome::Hashed(draft));
    }
}

fn installed(cmd: &Command) -> BTreeMap<Token, Outcome> {
    cmd.effects
        .iter()
        .map(|effect| {
            let (Action::Install(i) | Action::RecoverInstall(i)) = effect.action else {
                panic!()
            };
            (effect.token, Outcome::Installed(i.journal))
        })
        .collect()
}
mod pull;
mod push;

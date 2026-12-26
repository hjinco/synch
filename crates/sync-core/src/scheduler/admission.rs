use super::*;
use crate::namespace::Side;
use alloc::vec;

/// Immutable scheduling input. A policy may reorder candidates, but cannot
/// change their actions, release a fence or split a publication group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bid {
    pub token: Token,
    pub cost: Cost,
    pub recovery: bool,
    pub priority: u8,
    pub age: u64,
}

impl Bid {
    /// Compatibility ordering for callers of Scheduler::admit.
    pub fn rank(self) -> (bool, u64) {
        (self.recovery, self.age.saturating_add(self.priority.into()))
    }
}

struct Candidate {
    effects: Vec<Effect>,
    group: Option<Group>,
    resources: Resources,
    recovery: bool,
}

impl Candidate {
    fn group(group: Group, resources: Resources, recovery: bool) -> Self {
        Self {
            effects: group.members().iter().map(|c| c.effect).collect(),
            group: Some(group),
            resources,
            recovery,
        }
    }

    fn price(&self, frame: &Frame) -> Result<Cost, Wait> {
        // A rotation occupies one worker. Its staged sources coexist.
        let mut cost = Cost::worker(self.effects[0].action);
        let mut ready = 0;
        for e in &self.effects {
            let q = frame.quotes.get(&e.token).ok_or(Wait::Estimate)?;
            cost.bytes = cost.bytes.checked_add(q.bytes).ok_or(Wait::OverBudget)?;
            ready = ready.max(q.not_before);
            if self.recovery
                && q.reads
                    .difference(&self.resources.reads)
                    .any(|p| !self.resources.writes.contains(p))
            {
                return Err(Wait::Reserved);
            }
        }
        if ready > frame.now {
            return Err(Wait::Until(ready));
        }
        if !cost.fits(frame.limits) {
            return Err(Wait::OverBudget);
        }
        Ok(cost)
    }

    fn defer(&self, batch: &mut Batch, reason: Wait) {
        for e in &self.effects {
            batch.waiting.insert(e.token, reason);
        }
    }
}

#[derive(Default)]
struct Round {
    batch: Batch,
    candidates: Vec<Candidate>,
    // Includes unresolved publications whose workers have stopped.
    fences: Resources,
    busy: Resources,
    used: Cost,
}

impl Round {
    fn paths(
        &mut self,
        namespace: &Namespace,
        pending: Vec<Effect>,
        copies: &BTreeMap<Token, Capture>,
    ) -> Result<(), Error> {
        let plan = namespace.plan(pending.iter().copied(), copies)?;
        for effect in pending {
            if let Some(&reason) = plan.blocked.get(&effect.token.entry) {
                self.batch.waiting.insert(effect.token, Wait::Path(reason));
            }
        }
        for group in plan.groups {
            if let Some(token) = group.after() {
                for change in group.members() {
                    self.batch
                        .waiting
                        .insert(change.effect.token, Wait::Dependency(token));
                }
            } else {
                let resources = Resources::publication(&group);
                self.candidates
                    .push(Candidate::group(group, resources, false));
            }
        }
        Ok(())
    }

    fn collect(&mut self, scheduler: &Scheduler, frame: &Frame) -> Result<(), Error> {
        for work in scheduler.running.values() {
            self.busy.include(&work.resources);
            self.used = self.used.plus(work.cost).ok_or(Error::InvalidJournal)?;
        }
        for journal in scheduler.journals.values() {
            let original = journal.original()?;
            let resources = journal.reservations(&original);
            self.fences.include(&resources);
            if self.busy.conflicts(&resources) {
                continue;
            }
            let replay = original
                .recovering(&scheduler.entries)
                .ok_or(Error::InvalidJournal)?;
            if replay
                .members()
                .iter()
                .all(|m| scheduler.entries[&m.effect.token.entry].active().is_some())
            {
                self.candidates
                    .push(Candidate::group(replay, resources, true));
            }
        }
        let (mut local, mut remote) = (Vec::new(), Vec::new());
        for effect in scheduler.ready() {
            if scheduler.owners.contains_key(&effect.token.entry) {
                continue;
            }
            match effect.action {
                Action::Install(i)
                    if frame.remote.file(effect.token.entry) != i.pull.target.content =>
                {
                    self.batch
                        .waiting
                        .insert(effect.token, Wait::Path(Blocked::ChangedSource));
                }
                Action::Install(_) => local.push(effect),
                Action::Commit(p) if frame.local.file(effect.token.entry) != p.edit.content => {
                    self.batch
                        .waiting
                        .insert(effect.token, Wait::Path(Blocked::ChangedSource));
                }
                Action::Commit(_) => remote.push(effect),
                Action::RecoverInstall(_) | Action::Resolve(_) => {
                    return Err(Error::InvalidJournal);
                }
                _ => {
                    let entry = &scheduler.entries[&effect.token.entry];
                    self.candidates.push(Candidate {
                        effects: vec![effect],
                        group: None,
                        resources: Resources::preparation(entry, frame.local),
                        recovery: false,
                    });
                }
            }
        }
        let copies = scheduler.available_copies(frame, &local);
        self.paths(frame.local, local, &copies)?;
        self.paths(frame.remote, remote, &BTreeMap::new())
    }

    fn select<K: Ord>(
        mut self,
        frame: &Frame,
        since: &BTreeMap<Token, u64>,
        rank: impl Fn(Bid) -> K,
    ) -> Batch {
        let mut ranked = Vec::new();
        for candidate in self.candidates {
            let cost = match candidate.price(frame) {
                Ok(cost) => cost,
                Err(reason) => {
                    candidate.defer(&mut self.batch, reason);
                    continue;
                }
            };
            // A rotation inherits its highest member's rank, but remains
            // one indivisible command with the full staged byte cost.
            let key = candidate
                .effects
                .iter()
                .map(|e| {
                    rank(Bid {
                        token: e.token,
                        cost,
                        recovery: candidate.recovery,
                        priority: frame.quotes[&e.token].priority,
                        age: frame.now - since[&e.token],
                    })
                })
                .max()
                .expect("a candidate contains an effect");
            ranked.push((key, candidate, cost));
        }
        ranked.sort_unstable_by(|(left, a, _), (right, b, _)| {
            right
                .cmp(left)
                .then_with(|| a.effects[0].token.cmp(&b.effects[0].token))
        });
        let mut ahead = Resources::default();
        let mut reserved = self.used;
        for (_, mut candidate, cost) in ranked {
            for effect in &candidate.effects {
                let reads = &frame.quotes[&effect.token].reads;
                candidate.resources.reads.extend(reads);
            }
            if !candidate.recovery && self.fences.conflicts(&candidate.resources) {
                candidate.defer(&mut self.batch, Wait::Reserved);
                continue;
            }
            let locked =
                self.busy.conflicts(&candidate.resources) || ahead.conflicts(&candidate.resources);
            // A delayed writer must eventually get a turn even if other
            // readers continually arrive. Independent paths can still run.
            ahead.include(&candidate.resources);
            if locked {
                candidate.defer(&mut self.batch, Wait::Reserved);
                continue;
            }
            let Some(next) = reserved.plus(cost).filter(|n| n.fits(frame.limits)) else {
                candidate.defer(&mut self.batch, Wait::Capacity);
                // Leave room for an older large request as workers drain.
                reserved.bytes = reserved
                    .bytes
                    .saturating_add(cost.bytes)
                    .min(frame.limits.bytes);
                continue;
            };
            reserved = next;
            let work = Command {
                effects: candidate.effects,
                group: candidate.group,
                resources: candidate.resources,
                cost,
            };
            self.batch.commands.push(work);
        }
        self.batch
    }
}

impl Scheduler {
    // An invalidated capture stalls only its dependent conflict. A reused
    // copy can have an independent install or deletion of its own.
    fn available_copies(&self, frame: &Frame, local: &[Effect]) -> BTreeMap<Token, Capture> {
        let changing: BTreeSet<_> = local.iter().map(|e| e.token.entry).collect();
        let mut occupied = BTreeSet::new();
        let mut copies = BTreeMap::new();
        for effect in local {
            let token = effect.token;
            let Some(capture) = frame.copies.get(&token).copied() else {
                continue;
            };
            let binding = match capture {
                Capture::Create(b)
                    if !self.entries.contains_key(&b.id)
                        && !self.reserved_copy(b.id)
                        && frame.remote.file(b.id).is_none()
                        && frame.remote.owner(b.file.path).is_none()
                        && frame.local.file(b.id).is_none()
                        && frame.local.owner(b.file.path).is_none() =>
                {
                    b
                }
                Capture::Reuse(b)
                    if !changing.contains(&b.id) && frame.local.file(b.id) == Some(b.file) =>
                {
                    b
                }
                _ => continue,
            };
            if occupied.insert(binding.id) {
                copies.insert(token, capture);
            }
        }
        copies
    }

    /// Evaluate a complete round on the proposed state. The caller commits
    /// its snapshot before dispatch. A failed admission changes nothing.
    pub fn admit(&mut self, frame: &Frame) -> Result<Batch, Error> {
        self.admit_ranked(frame, Bid::rank)
    }

    /// Prefer higher keys, breaking ties by the stable command token.
    /// Eligibility, recovery, conflict and capacity checks always apply.
    pub fn admit_ranked<K: Ord>(
        &mut self,
        frame: &Frame,
        rank: impl Fn(Bid) -> K,
    ) -> Result<Batch, Error> {
        if frame.now < self.now {
            return Err(Error::TimeReversed);
        }
        if frame.local.side() != Side::Local || frame.remote.side() != Side::Remote {
            return Err(Error::Path(PathError::WrongSide));
        }
        let mut round = Round::default();
        round.collect(self, frame)?;
        let since = self
            .ready()
            .map(|e| {
                (
                    e.token,
                    self.since.get(&e.token).copied().unwrap_or(frame.now),
                )
            })
            .collect();
        let batch = round.select(frame, &since, rank);
        self.since = since;
        self.now = frame.now;
        for command in &batch.commands {
            let id = command.id();
            if let Some(group) = &command.group
                && !self.owners.contains_key(&id.entry)
            {
                let journal = Journal::record(group, &command.resources);
                for entry in journal.members.keys() {
                    self.owners.insert(*entry, id.entry);
                }
                self.journals.insert(id.entry, journal);
            }
            self.running.insert(id, command.clone());
        }
        Ok(batch)
    }
}

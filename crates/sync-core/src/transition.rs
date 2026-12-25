use crate::reconcile::{Decision, Observation};
use crate::{
    Action, Checkpoint, Draft, Edit, Effect, EntryId, Error, Event, File, Head, Install, Local,
    MAX_REVISION, Method, Outcome, Policy, Proposal, Pull, Token,
};

/// A write-ahead barrier. A lost storage acknowledgement is handled by
/// reopening the actual checkpoint, never by guessing whether it committed.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
#[must_use]
pub struct Transition {
    next: Entry,
    dispatch: bool,
    created: Option<crate::Binding>,
}

impl Transition {
    pub fn checkpoint(&self) -> Checkpoint {
        self.next.checkpoint()
    }

    /// Register this fresh local binding for observation in the same
    /// transaction as the checkpoint. Fail the transaction if occupied.
    pub fn created(&self) -> Option<crate::Binding> {
        self.created
    }

    /// Call only after the checkpoint is durable. A stale completion is a
    /// no-op and must not redeliver the outstanding effect.
    pub fn persisted(self) -> (Entry, Option<Effect>) {
        (
            self.next,
            if self.dispatch {
                self.next.active()
            } else {
                None
            },
        )
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Entry(Checkpoint);

impl Entry {
    /// Start from a known common revision, or Head::NEW for a new file.
    pub fn synced(id: EntryId, head: Head) -> Result<Self, Error> {
        head.validate()?;
        Ok(Self(Checkpoint {
            last_path: head.content.map(|f| f.path),
            id,
            base: head,
            remote: head,
            changed_root: None,
            local: Local::Verified(head.content),
            generation: 0,
            sequence: 0,
            attempt: None,
            paused: false,
            policy: Policy::default(),
        }))
    }

    /// Load a verified three-way observation from a host with its own
    /// durable journal. This creates a new delivery scope. Never use it to
    /// overwrite a submitted attempt or to resume an old worker token.
    /// Resolve those through restore or the host's receipt journal first.
    pub fn reconcile(
        id: EntryId,
        base: Head,
        local: Option<File>,
        remote: Head,
        policy: Policy,
    ) -> Result<Transition, Error> {
        Self::from_observation(
            id,
            Observation {
                base,
                local,
                remote,
                policy,
                same_root: true,
            },
        )
    }

    /// Admit a fresh verified observation, retaining stronger descriptor
    /// evidence if the host can distinguish a rewrite from a pure rename.
    pub fn from_observation(id: EntryId, observation: Observation) -> Result<Transition, Error> {
        let Observation {
            base,
            local,
            remote,
            policy,
            same_root,
        } = observation;
        if remote.revision < base.revision {
            return Err(Error::InvalidRevision);
        }
        let mut state = Self::synced(id, base)?.0;
        state.observe_remote(remote, same_root)?;
        state.policy = policy;
        // Fold the initial invalidation and completed verification into
        // one proposed checkpoint. There is no Hash effect to dispatch.
        state.rescan()?;
        state.observed(local)?;
        state.check()?;
        Ok(Transition {
            next: Self(state),
            dispatch: state.attempt.is_some(),
            created: None,
        })
    }

    pub fn checkpoint(&self) -> Checkpoint {
        self.0
    }

    /// Decode a durable snapshot without ever reissuing its old delivery token.
    pub fn restore(id: EntryId, saved: Checkpoint) -> Result<Transition, Error> {
        if saved.id != id {
            return Err(Error::Invariant);
        }
        saved.check()?;
        Self(saved).step(Event::Reopen)
    }

    /// The scheduler has durable proof that this request never left its
    /// queue. Re-observe instead of replaying an unissued commit or install.
    pub(crate) fn unissued(mut saved: Checkpoint) -> Result<Self, Error> {
        saved.check()?;
        if matches!(
            saved.attempt,
            Some(Action::Resolve(_) | Action::RecoverInstall(_))
        ) {
            return Err(Error::Invariant);
        }
        saved.rescan()?;
        saved.check()?;
        Ok(Self(saved))
    }

    pub fn id(&self) -> EntryId {
        self.0.id
    }
    pub fn base(&self) -> Head {
        self.0.base
    }
    pub fn remote(&self) -> Head {
        self.0.remote
    }
    pub fn local(&self) -> Local {
        self.0.local
    }

    /// A draft describes the latest observation, independently of an older
    /// proposal awaiting its receipt. Derive it so it cannot drift from local.
    pub fn draft(&self) -> Option<Draft> {
        (self.local() != Local::Verified(self.base().content)).then_some(Draft {
            generation: self.0.generation,
            local: self.local(),
        })
    }

    pub fn attempt(&self) -> Option<Action> {
        self.0.attempt
    }
    pub fn paused(&self) -> bool {
        self.0.paused
    }
    pub fn active(&self) -> Option<Effect> {
        if self.paused() {
            return None;
        }
        Some(Effect {
            token: self.0.token(),
            action: self.attempt()?,
        })
    }

    pub fn settled(&self) -> bool {
        self.attempt().is_none() && self.draft().is_none() && self.base() == self.remote()
    }

    pub fn check(&self) -> Result<(), Error> {
        self.0.check()
    }

    pub fn step(&self, event: Event) -> Result<Transition, Error> {
        let mut next = self.0;
        let mut created = None;
        match event {
            Event::LocalChanged => next.changed()?,
            Event::Reroute(route) => {
                if self.active().is_some_and(|a| a.token == route.token()) {
                    let install = route.redirect(self).ok_or(Error::WrongOutcome)?;
                    next.request(Action::Install(install))?;
                }
            }
            Event::Remote {
                entry,
                head,
                same_root,
            } => {
                if entry != self.id() {
                    return Err(Error::WrongOutcome);
                }
                if next.observe_remote(head, same_root)?
                    && next.attempt.and_then(Action::recovery).is_none()
                    && !matches!(next.attempt, Some(Action::Recreate(_)))
                {
                    next.rescan()?;
                }
            }
            Event::Configure(policy) if next.policy != policy => {
                next.policy = policy;
                if matches!(
                    next.attempt,
                    Some(Action::Download(_) | Action::Merge { .. })
                ) {
                    next.rescan()?;
                }
            }
            Event::Reopen => next.recover()?,
            Event::Retry if self.paused() => next.recover()?,
            Event::Configure(_) | Event::Retry => (),
            Event::Completed(token, outcome) => {
                if let Some(effect) = self.active().filter(|e| e.token == token) {
                    if let (Action::Recreate(file), Outcome::Allocated(id)) =
                        (effect.action, outcome)
                    {
                        if id == self.id() {
                            return Err(Error::WrongOutcome);
                        }
                        created = Some(crate::Binding { id, file });
                        next.observed(None)?;
                    } else {
                        next.complete(effect.action, outcome)?;
                    }
                }
            }
        }
        next.check()?;
        Ok(Transition {
            next: Self(next),
            created,
            dispatch: self.0.sequence != next.sequence,
        })
    }
}

impl Checkpoint {
    fn token(&self) -> Token {
        Token {
            entry: self.id,
            sequence: self.sequence,
        }
    }

    fn request(&mut self, action: Action) -> Result<(), Error> {
        self.sequence = self.sequence.checked_add(1).ok_or(Error::Exhausted)?;
        self.paused = false;
        self.attempt = Some(action);
        Ok(())
    }

    fn invalidate(&mut self) -> Result<(), Error> {
        self.generation = self.generation.checked_add(1).ok_or(Error::Exhausted)?;
        self.local = Local::Unverified;
        Ok(())
    }

    fn changed(&mut self) -> Result<(), Error> {
        self.invalidate()?;
        match self.attempt {
            // Finish staging before verification. An undo may reuse the upload.
            Some(Action::Upload(_)) if !self.paused => Ok(()),
            Some(Action::Verify(p)) => self.request(Action::Verify(p)),
            Some(a) if a.recovery().is_some() => Ok(()),
            _ => self.request(Action::Hash),
        }
    }

    fn recover(&mut self) -> Result<(), Error> {
        self.invalidate()?;
        self.request(
            self.attempt
                .and_then(Action::recovery)
                .unwrap_or(Action::Hash),
        )
    }

    fn rescan(&mut self) -> Result<(), Error> {
        self.invalidate()?;
        self.request(Action::Hash)
    }

    fn accept_base(&mut self, head: Head) {
        self.base = head;
        self.changed_root = self.changed_root.filter(|&last| last > head.revision);
    }

    fn observe_remote(&mut self, head: Head, same_root: bool) -> Result<bool, Error> {
        head.validate()?;
        for known in [self.remote, self.base] {
            if head.revision == known.revision && head != known {
                return Err(Error::InvalidRevision);
            }
        }
        if head.revision <= self.remote.revision {
            return Ok(false);
        }
        self.remote = head;
        if !same_root {
            self.changed_root = Some(head.revision);
        }
        Ok(true)
    }

    fn complete(&mut self, action: Action, outcome: Outcome) -> Result<(), Error> {
        match (action, outcome) {
            (_, Outcome::Failed) => {
                self.paused = true;
                Ok(())
            }
            (Action::Hash, Outcome::Hashed(file)) => self.observed(Some(file)),
            (Action::Hash, Outcome::Missing) => self.observed(None),
            (Action::Seal(edit), Outcome::Sealed(mutation)) => {
                let p = Proposal { edit, mutation };
                self.request(if edit.metadata_only() {
                    Action::Verify(p)
                } else {
                    Action::Upload(p)
                })
            }
            (Action::Upload(p), Outcome::Uploaded) => self.request(Action::Verify(p)),
            (Action::Verify(p), Outcome::Hashed(file)) => self.verify(p, Some(file)),
            (Action::Verify(p), Outcome::Missing) => self.verify(p, None),
            (Action::Commit(p) | Action::Resolve(p), Outcome::Accepted(id)) if id == p.mutation => {
                let published = Head {
                    revision: p.edit.base.revision + 1,
                    content: p.edit.content,
                };
                self.observe_remote(published, false)?;
                self.accept_base(published);
                self.rescan()
            }
            (
                Action::Commit(p) | Action::Resolve(p),
                Outcome::Rejected {
                    mutation,
                    head,
                    same_root,
                },
            ) if mutation == p.mutation && head.revision >= self.base.revision => {
                self.observe_remote(head, same_root)?;
                self.rescan()
            }
            (Action::Download(pull), Outcome::Downloaded(hash))
                if pull.target.content.map(|f| f.digest) == Some(hash) =>
            {
                let method = match self.decision(pull.expected, pull.target, self.policy) {
                    Decision::Conflict => Method::Conflict(self.policy.conflict),
                    Decision::Download => Method::Replace,
                    _ => return Err(Error::Invariant),
                };
                let output = if method == Method::Replace {
                    pull.destination(self.base)
                } else {
                    pull.target.content
                };
                self.install(pull, output, method)
            }
            (Action::Merge { pull, .. }, Outcome::Merged(hash)) => {
                let mut file = pull.destination(self.base).ok_or(Error::Invariant)?;
                file.digest = hash;
                self.install(pull, Some(file), Method::Merged)
            }
            (Action::Merge { pull, .. }, Outcome::Conflict(hash))
                if pull.target.content.map(|f| f.digest) == Some(hash) =>
            {
                self.install(
                    pull,
                    pull.target.content,
                    Method::Conflict(self.policy.conflict),
                )
            }
            (Action::Install(i) | Action::RecoverInstall(i), Outcome::Installed(key))
                if key == i.journal =>
            {
                self.last_path = i.output.or(i.pull.expected).map(|f| f.path);
                self.accept_base(i.pull.target);
                self.rescan()
            }
            (Action::Install(i) | Action::RecoverInstall(i), Outcome::PreservedOnly(key))
                if i.journal == key && i.preservation().is_some() =>
            {
                self.rescan()
            }
            (Action::Install(_) | Action::RecoverInstall(_), Outcome::NotApplied) => self.rescan(),
            _ => Err(Error::WrongOutcome),
        }
    }

    fn verify(&mut self, p: Proposal, live: Option<File>) -> Result<(), Error> {
        if live != p.edit.content {
            return self.observed(live);
        }
        self.local = Local::Verified(live);
        self.request(Action::Commit(p))
    }

    fn install(&mut self, pull: Pull, output: Option<File>, method: Method) -> Result<(), Error> {
        self.request(Action::Install(Install {
            journal: self.token(),
            base_revision: self.base.revision,
            same_root: self.changed_root.is_none(),
            pull,
            output,
            method,
            retained: None,
        }))
    }

    fn observed(&mut self, content: Option<File>) -> Result<(), Error> {
        if let Some(file) = content {
            self.last_path = Some(file.path);
        }
        self.local = Local::Verified(content);
        self.attempt = None;
        let pull = Pull {
            expected: content,
            target: self.remote,
        };
        match self.decision(content, self.remote, self.policy) {
            Decision::Align => {
                self.accept_base(self.remote);
                Ok(())
            }
            Decision::Publish => {
                if self.remote.revision == MAX_REVISION {
                    return Err(Error::Exhausted);
                }
                self.accept_base(self.remote);
                self.request(Action::Seal(Edit {
                    generation: self.generation,
                    base: self.base,
                    content,
                }))
            }
            Decision::Recreate(file) => self.request(Action::Recreate(file)),
            Decision::Move(file) => self.install(pull, Some(file), Method::Move),
            Decision::Remove => self.install(pull, None, Method::Remove),
            Decision::Conflict if self.remote.deleted() => {
                self.install(pull, None, Method::Conflict(self.policy.conflict))
            }
            Decision::Download | Decision::Conflict => self.request(Action::Download(pull)),
            Decision::Merge => self.request(Action::Merge {
                base: self.base,
                pull,
            }),
        }
    }
}

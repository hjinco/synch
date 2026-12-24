use crate::reconcile::Decision;
use crate::{Action, Checkpoint, Edit, Error, Install, Local, MAX_REVISION, Method, Pull};

impl Checkpoint {
    pub(crate) fn check(&self) -> Result<(), Error> {
        self.base.validate()?;
        self.remote.validate()?;
        if self.changed_root.is_some_and(|revision| {
            revision <= self.base.revision || revision > self.remote.revision
        }) || self.remote.revision < self.base.revision
            || self.remote.revision == self.base.revision && self.remote != self.base
            || self.attempt.is_some() && (self.sequence == 0 || self.generation == 0)
        {
            return Err(Error::Invariant);
        }
        let valid = match self.attempt {
            None => {
                !self.paused
                    && self.local == Local::Verified(self.base.content)
                    && self.base == self.remote
            }
            Some(Action::Recreate(file)) => {
                self.base.deleted() && self.local == Local::Verified(Some(file))
            }
            Some(Action::Hash) => self.local == Local::Unverified,
            Some(Action::Seal(edit)) => {
                self.valid_edit(edit)
                    && edit.generation == self.generation
                    && self.local != Local::Unverified
                    && self.base == self.remote
            }
            Some(Action::Upload(p)) if p.edit.metadata_only() => false,
            Some(Action::Upload(p) | Action::Verify(p)) => {
                self.valid_edit(p.edit) && self.base == self.remote
            }
            Some(Action::Commit(p) | Action::Resolve(p)) => self.valid_edit(p.edit),
            Some(Action::Download(pull)) => {
                self.preparing(pull)
                    && matches!(
                        self.decision(pull.expected, self.remote, self.policy),
                        Decision::Download | Decision::Conflict
                    )
            }
            Some(Action::Merge { base, pull }) => {
                self.preparing(pull)
                    && self.base == base
                    && self.decision(pull.expected, self.remote, self.policy) == Decision::Merge
            }
            Some(Action::Install(i) | Action::RecoverInstall(i)) => self.valid_install(i),
        };
        valid.then_some(()).ok_or(Error::Invariant)
    }

    fn valid_edit(&self, edit: Edit) -> bool {
        edit.generation != 0
            && edit.generation <= self.generation
            && edit.base == self.base
            && edit.base.revision < MAX_REVISION
            && !edit.base.deleted()
            && edit.base.content != edit.content
            && (self.local == Local::Unverified || self.local == Local::Verified(edit.content))
    }

    fn preparing(&self, pull: Pull) -> bool {
        self.local == Local::Verified(pull.expected)
            && pull.target == self.remote
            && self.remote.revision > self.base.revision
            && self.remote.content.is_some()
    }

    fn valid_install(&self, i: Install) -> bool {
        let Pull { target, expected } = i.pull;
        if i.base_revision != self.base.revision
            || i.journal.entry != self.id
            || i.journal.sequence == 0
            || i.journal.sequence >= self.sequence
            || self.local != Local::Unverified && self.local != Local::Verified(expected)
            || target.revision < self.base.revision
            || target.revision > self.remote.revision
            || target.revision == self.remote.revision && target != self.remote
        {
            return false;
        }
        if i.method == Method::Relocate {
            return target == self.base
                && i.retained.is_none()
                && expected != self.base.content
                && matches!((expected, i.output), (Some(from),Some(to)) if from.path != to.path && from.digest == to.digest);
        }
        if target.revision == self.base.revision {
            return false;
        }
        if let Some(kept) = i.retained {
            return matches!(i.method, Method::Conflict(_))
                && kept.id != self.id
                && self.base.content.map(|f| f.path) == Some(kept.file.path)
                && matches!((expected,target.content,i.output), (Some(source),Some(remote),Some(output))
                    if source.path != kept.file.path && remote.path == kept.file.path
                    && output.path == source.path && output.digest == remote.digest);
        }
        // A settings change cannot rewrite the history of an issued write.
        let policy = crate::Policy {
            merge_text: true,
            ..self.policy
        };
        // A later rewrite supersedes the checkpoint's last-change marker.
        // The older installation must still match its own journaled evidence.
        if self.changed_root.is_none_or(|last| last <= target.revision)
            && i.same_root != self.changed_root.is_none()
        {
            return false;
        }
        let decision = crate::Observation {
            base: self.base,
            local: expected,
            remote: target,
            policy,
            same_root: i.same_root,
        }
        .decision();
        match (decision, i.method) {
            (Decision::Download, Method::Replace) => i.pull.destination(self.base) == i.output,
            (Decision::Move(file), Method::Move) => i.output == Some(file),
            (Decision::Remove, Method::Remove) => i.output.is_none(),
            (Decision::Merge, Method::Merged) => {
                i.output.is_some()
                    && i.output.map(|f| f.path) == i.pull.destination(self.base).map(|f| f.path)
            }
            (Decision::Conflict | Decision::Merge, Method::Conflict(_)) => {
                i.output == target.content
            }
            _ => false,
        }
    }
}

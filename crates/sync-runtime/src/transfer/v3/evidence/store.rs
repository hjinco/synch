//! A failed batched compare may be retried as individual transactions.
//! Only a matching Stored(Applied) commits the proposed member states.
use crate::execution::effects;
use sync_trace::{
    Scope,
    evidence::{
        Subject,
        pull::{Effect, StorePhase as Phase},
    },
};
use sync_vault_store::PushWrite;

pub(in crate::transfer::v3) struct Transaction<'a> {
    scope: &'a Scope,
    id: Option<u64>,
}

impl<'a> Transaction<'a> {
    pub(in crate::transfer::v3) fn begin(scope: &'a Scope, writes: &[PushWrite]) -> Self {
        let id = effects::note(
            scope,
            Subject::default(),
            Effect::Transaction {
                members: writes.len().try_into().unwrap_or(u32::MAX),
            },
        );
        let tx = Self { scope, id };
        if id.is_some() {
            for write in writes {
                tx.member(write);
            }
        }
        tx
    }

    fn member(&self, write: &PushWrite) {
        let old = write.preimage();
        let next = &write.next;
        let file = Subject::file(&next.entry_id);
        let before = old.map_or(file, super::state_subject);
        let phase = if old.is_none() {
            Phase::Absent
        } else if before.edit.is_some() {
            Phase::Draft
        } else if before.submission.is_some() {
            Phase::Submitted
        } else {
            Phase::Clean
        };
        let base = old.map_or(0, |s| s.base.revision);
        let journal = old
            .and_then(|s| s.remote.as_ref())
            .is_some_and(|r| r.revision > base);
        effects::note(
            self.scope,
            before.because(self.id),
            Effect::Before { phase, journal },
        );

        let mut subject = Subject {
            path: next
                .local
                .as_ref()
                .and_then(|l| l.path.as_deref())
                .or(next.base.path.as_deref()),
            ..file.because(self.id)
        };
        let phase = if write.retires_draft() {
            Phase::Retired
        } else if let Some(new) = &next.dirty {
            if write.queues_draft() {
                subject.edit = Some(&new.mutation_id);
                Phase::Draft
            } else {
                subject.submission = Some(&new.mutation_id);
                Phase::Submitted
            }
        } else {
            Phase::Clean
        };
        let journal = next
            .remote
            .as_ref()
            .is_some_and(|r| r.revision > next.base.revision);
        effects::note(
            self.scope,
            subject,
            Effect::Proposed {
                phase,
                journal,
                advanced: next.base.revision > base,
            },
        );
    }

    pub(in crate::transfer::v3) fn finish(self, applied: Option<bool>) {
        effects::result(
            self.scope,
            self.id,
            Effect::Stored(effects::outcome(applied)),
        );
    }
}

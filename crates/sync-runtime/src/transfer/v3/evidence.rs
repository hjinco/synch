//! Record only the local references and comparisons used by the live
//! worker. Neither a cursor nor a server-supplied error is an identity.
use super::{Blocks, Host, Id, Operation, ServerRejection, StateRow};
use crate::{
    execution::projection::{Cast, mirror},
    execution::publication::CommitFailure,
};
use sync_core::{
    planner::{execution, push, recovery::dispatch},
    publication::{BeforeRefresh, Phase, Proof, Work},
};
use sync_trace::{
    Worker,
    evidence::{
        Detail, Subject,
        push::{self as t, Push, Window},
    },
};
use sync_vault_store::PendingRow;

pub(crate) mod pull;
mod replay;
pub(super) mod store;
pub(crate) use replay::{replay, window};

mirror! {
    super::receipt::History => t::History { HeadMatch, Exact, Missing, Different }
    super::receipt::Action => t::Recovery { Retry, History, Reopen, Defer }
    CommitFailure => t::Rejection { Stale, Quota, Retry, Rebuild, CancelAndRebuild, Permanent }
    Proof => t::Proof { Metadata, SubmittedUpload, Transfer }
    dispatch::Claim => t::Claim { Lookup, Reopen, Defer }
    dispatch::Receipt => t::Receipt { Deferred, Reopen, Accepted, Moved }
    BeforeRefresh => t::Before { Queued, Reopen, RecoverReceipt }
    dispatch::Resume => t::Resume { Refresh, Reopen, Accepted, Rescan, Defer }
    push::FollowUp => t::FollowUp { Settled, Edit, Create }
}

fn input(value: execution::Input) -> t::Input {
    use execution::Input::*;
    match value {
        RecoveryPending => t::Input::RecoveryPending,
        Listed => t::Input::Listed,
        Legacy => t::Input::Legacy,
        Block {
            phase,
            blocked,
            displaced,
            matches_source,
            proof,
            ..
        } => t::Input::Block {
            submitted: phase == Phase::Submitted,
            blocked,
            displaced,
            matches_source,
            proof: proof.cast(),
        },
    }
}

pub(super) fn worker(work: Work) -> Worker {
    crate::driver::trace::worker(execution::Command::Publish(work))
}
pub(super) fn plan<M>(value: push::Command<M>) -> t::Plan {
    match value {
        push::Command::AwaitHash => t::Plan::AwaitHash,
        push::Command::Metadata(push::Metadata::Verify) => t::Plan::VerifyMetadata,
        push::Command::Metadata(push::Metadata::Replay(_)) => t::Plan::ReplayMetadata,
        push::Command::ReplayUpload(_) => t::Plan::ReplayUpload,
        push::Command::Body => t::Plan::Seal,
    }
}
pub(super) fn metadata<M>(value: push::AfterMetadata<M>) -> t::Metadata {
    match value {
        push::AfterMetadata::Dispatch => t::Metadata::Dispatch,
        push::AfterMetadata::Replay(_) => t::Metadata::Replay,
        push::AfterMetadata::Defer => t::Metadata::Defer,
    }
}

pub(super) fn pending_subject(p: &PendingRow) -> Subject<'_> {
    let queued = p.queued_block() || p.queued_v2();
    Subject {
        edit: queued.then_some(p.mutation_id.as_str()),
        submission: (!queued).then_some(p.mutation_id.as_str()),
        ..Subject::file(&p.entry_id)
    }
}

pub(super) fn state_subject(state: &StateRow) -> Subject<'_> {
    let mut subject = state
        .dirty
        .as_ref()
        .map_or_else(|| Subject::file(&state.entry_id), pending_subject);
    subject.path = state
        .local
        .as_ref()
        .and_then(|r| r.path.as_deref())
        .or(state.base.path.as_deref());
    subject
}

pub(super) fn response<E>(result: &Result<Result<u64, ServerRejection>, E>) -> Push {
    match result {
        Err(_) => Push::Response(t::Reply::Invalid),
        Ok(Ok(_)) => Push::Response(t::Reply::Accepted),
        Ok(Err(e)) => Push::Rejected(CommitFailure::classify(&e.code).cast()),
    }
}

pub(super) fn journal(stored: bool) -> Push {
    Push::Journal(if stored {
        t::Journal::Committed
    } else {
        t::Journal::Unknown
    })
}

impl<H: Host, T> Blocks<'_, H, T> {
    pub(super) fn push_note(&self, subject: Subject<'_>, event: Push) -> Option<u64> {
        self.coordinator
            .trace()
            .note(subject, || Detail::Push(event))
    }

    pub(super) fn observe_edit(
        &self,
        state: &StateRow,
        event: impl FnOnce() -> Push,
    ) -> Option<u64> {
        let trace = self.coordinator.trace();
        if !trace.enabled() {
            return None;
        }
        trace.note(state_subject(state), || Detail::Push(event()))
    }

    pub(super) fn next_edit(&self, cause: Option<u64>, draft: Option<&sync_vault_store::Mutation>) {
        if let (Some(cause), Some(draft)) = (cause, draft) {
            self.push_note(
                Subject::file(&draft.entry_id)
                    .with_edit(&draft.mutation_id)
                    .because(Some(cause)),
                Push::NextEdit,
            );
        }
    }

    pub(super) fn select(&self, state: &StateRow, result: t::Selection) {
        if self.coordinator.trace().enabled()
            && let Some(p) = state.dirty.as_ref()
        {
            self.push_note(
                state_subject(state),
                Push::Selection {
                    result,
                    submitted: !p.queued_block() && !p.queued_v2(),
                    upload: p.upload_commit(),
                    deleted: p.op == Operation::Delete,
                },
            );
        }
    }

    /// A top-level error is not an identity-checked rejection of a
    /// particular member. No caller can use it to reopen a submission.
    pub(super) fn submit_error(
        &self,
        error: super::SubmitError<H::Error>,
        cause: Option<u64>,
        member: impl FnOnce(t::Reply),
    ) -> H::Error
    where
        T: sync_vault_store::Tables<Error: Into<H::Error>>,
    {
        let invalid = matches!(error, super::SubmitError::InvalidReply(_));
        let error = error.into_inner();
        let code = self.observe_upload_error(&error);
        if cause.is_some() {
            if invalid {
                member(t::Reply::Invalid);
            } else if let Some(code) = code.as_deref().filter(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            }) {
                self.push_note(
                    Subject::default().because(cause),
                    Push::RequestFailure(CommitFailure::classify(code).cast()),
                );
                member(t::Reply::NoMemberResult);
            } else {
                member(t::Reply::Unobserved);
            }
        }
        error
    }

    pub(super) fn submission(
        &self,
        entry: Id,
        mutation: Id,
        cause: Option<u64>,
        event: Push,
    ) -> Option<u64> {
        if !self.coordinator.trace().enabled() {
            return None;
        }
        self.push_note(
            Subject::file(&entry.to_string())
                .with_submission(&mutation.to_string())
                .because(cause),
            event,
        )
    }

    pub(super) fn journal_result(&self, old: &StateRow, next: &StateRow, stored: bool) {
        if self.coordinator.trace().enabled()
            && let Some(p) = next.dirty.as_ref()
        {
            self.push_note(
                state_subject(old).with_submission(&p.mutation_id),
                journal(stored),
            );
        }
    }

    pub(super) fn admitted(
        &self,
        cause: Option<u64>,
        token: sync_core::Token,
        id: &str,
        interactive: bool,
        observed: execution::Input,
        command: execution::Command,
    ) {
        if cause.is_some() {
            self.coordinator
                .trace()
                .note(Subject::file(id).because(cause), || {
                    Detail::Window(Window::Admit {
                        delivery: token.sequence,
                        input: input(observed),
                        worker: crate::driver::trace::worker(command),
                        interactive,
                    })
                });
        }
    }

    pub(super) fn joined(&self, cause: Option<u64>, token: sync_core::Token, accepted: bool) {
        let delivery = token.sequence;
        #[cfg(feature = "test-support")]
        self.host.planned_file(
            token.entry,
            if accepted {
                sync_trace::File::Complete { delivery }
            } else {
                sync_trace::File::Ignored { delivery }
            },
        );
        if cause.is_some()
            && let Ok(entry) = Id::from_bytes(token.entry.0.to_be_bytes())
        {
            self.coordinator
                .trace()
                .note(Subject::file(&entry.to_string()).because(cause), || {
                    Detail::Window(if accepted {
                        Window::Complete { delivery }
                    } else {
                        Window::Ignored { delivery }
                    })
                });
        }
    }
}

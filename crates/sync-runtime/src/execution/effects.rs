//! Intent is never proof of a mutation. Emit a separate receipt as soon
//! as the host returns, before any subsequent store or lifetime checks.
use sync_trace::{
    Scope,
    evidence::{
        Detail, Subject,
        pull::{Effect, Method, ResultKind},
    },
};

pub(crate) fn note(scope: &Scope, subject: Subject<'_>, effect: Effect) -> Option<u64> {
    scope.note(subject, || Detail::Effect(effect))
}

pub(crate) fn result(scope: &Scope, cause: Option<u64>, effect: Effect) {
    if cause.is_some() {
        note(scope, Subject::default().because(cause), effect);
    }
}

pub(crate) fn outcome(result: Option<bool>) -> ResultKind {
    match result {
        Some(true) => ResultKind::Applied,
        Some(false) => ResultKind::Declined,
        None => ResultKind::Unknown,
    }
}

// For unconditional writes only. An error leaves the mutation unknown.
pub(crate) fn completion<T, E>(result: &Result<T, E>) -> ResultKind {
    outcome(result.is_ok().then_some(true))
}

pub(crate) struct Write<'a> {
    scope: &'a Scope,
    id: Option<u64>,
}

impl<'a> Write<'a> {
    pub(crate) fn begin(
        scope: &'a Scope,
        subject: Subject<'_>,
        method: Method,
        to: Option<&str>,
    ) -> Self {
        let id = note(scope, subject, Effect::Write(method));
        if id.is_some()
            && let Some(to) = to
        {
            note(scope, Subject::path(to).because(id), Effect::Destination);
        }
        Self { scope, id }
    }
    fn finish(self, status: ResultKind) {
        result(self.scope, self.id, Effect::Written(status));
    }
    pub(crate) fn completed<E>(self, response: Result<(), E>) -> Result<(), E> {
        self.finish(completion(&response));
        response
    }
    // A replayed move can confirm an earlier publication without
    // mutating either endpoint in this attempt.
    pub(crate) fn verified<E>(self, response: Result<bool, E>) -> Result<bool, E> {
        let status = match &response {
            Ok(true) => ResultKind::Verified,
            Ok(false) => ResultKind::Declined,
            Err(_) => ResultKind::Unknown,
        };
        self.finish(status);
        response
    }
    pub(crate) fn conditional<E>(self, response: Result<bool, E>) -> Result<bool, E> {
        self.finish(outcome(response.as_ref().ok().copied()));
        response
    }
    pub(crate) fn optional<E>(self, response: Result<Option<bool>, E>) -> Result<Option<bool>, E> {
        self.finish(outcome(response.as_ref().ok().map(|v| *v == Some(true))));
        response
    }
}

pub(crate) async fn checkpoint<E>(
    scope: &Scope,
    advanced: bool,
    save: impl Future<Output = Result<(), E>>,
) -> Result<(), E> {
    let id = note(scope, Subject::default(), Effect::Cursor { advanced });
    let saved = save.await;
    result(scope, id, Effect::Checkpoint(completion(&saved)));
    saved
}

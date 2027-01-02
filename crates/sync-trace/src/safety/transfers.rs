use super::*;

// A mutation ID, an edit generation and an entry have different lifetimes.
// No identifier remains meaningful beyond its store or recording interval.
type Id = u64;
type Edit = (Id, Id);
type Submission = (Id, Id);

#[derive(Default)]
pub(super) struct Transfers {
    requests: BTreeMap<Submission, Request>,
    work: work::Work,
    refresh: BTreeSet<u64>,
    reopened: BTreeMap<Edit, Id>,
    published: BTreeMap<Edit, (Id, u64)>,
    acks: BTreeMap<u64, Submission>,
    protected: BTreeMap<Edit, Protection>,
    writes: BTreeMap<u64, (Edit, Method, Option<Id>)>,
    transactions: BTreeMap<u64, Transaction>,
    members: usize,
    last_input: u64,
}

#[derive(Default)]
struct Request {
    edit: Option<Id>,
    journal: Option<u64>,
    dispatch: Option<u64>,
    uncertain: Option<(Option<u64>, u64)>,
    proof: Option<u64>,
    rejection: Option<u64>,
    accepted: bool,
    preserved: bool,
    reopened_as: Option<Id>,
    changed: Option<u64>,
    next: Option<(u64, Edit)>,
    attempt: Option<(Push, u64, u64)>,
}

#[derive(Default)]
struct Protection {
    required: u64,
    previously_saved: bool,
    confirmed: Option<u64>,
    written: Option<(u64, Method, Option<Id>)>,
}

#[derive(Default)]
struct Transaction {
    count: usize,
    before: BTreeMap<Id, Evidence>,
    proposed: BTreeMap<Id, Evidence>,
    invalid: bool,
}

impl Transaction {
    fn complete(&self) -> bool {
        !self.invalid
            && self.count > 0
            && self.before.len() == self.count
            && self.proposed.len() == self.count
            && self.before.keys().eq(self.proposed.keys())
    }
}

impl Transfers {
    pub(super) fn outstanding(&self) -> bool {
        self.work.outstanding() || !self.transactions.is_empty()
    }

    pub(super) fn full(&self) -> bool {
        self.work.len()
            + self.refresh.len()
            + self.reopened.len()
            + self.requests.len()
            + self.published.len()
            + self.acks.len()
            + self.protected.len()
            + self.writes.len()
            + self.transactions.len()
            + self.members
            >= 4 * crate::MAX_RECORDS
    }

    pub(super) fn pending(&self, report: &mut Report) {
        if !self.transactions.is_empty() {
            for check in [StaleResult, UnsentEdit, AmbiguousCommit] {
                report.missing(check, "Store result not observed");
            }
        }
        if !self.protected.is_empty() {
            report.missing(UnsentEdit, "Missing write result or final conflict owner");
        }
        for request in self.requests.values() {
            if request.next.is_some() {
                report.missing(StaleResult, "Missing commit for a newer edit");
            }
            if request.dispatch.is_some() && request.proof.is_none() && !request.preserved {
                report.missing(
                    AmbiguousCommit,
                    "Dispatched request still awaits proof or a later store transition",
                );
            }
            if request.attempt.is_some() {
                report.missing(
                    RecoveryProgress,
                    "No resolution observed for a pending recovery",
                );
            }
        }
    }

    pub(super) fn observe(&mut self, seq: u64, e: Evidence, report: &mut Report) {
        self.work.observe(seq, e, report);
        match e.detail {
            Detail::Push(p) => self.push(seq, e, p, report),
            Detail::Effect(effect) => self.effect(seq, e, effect, report),
            Detail::Pull(Pull::Preserve { already_saved }) => {
                if let Some(edit) = e.file.zip(e.edit) {
                    self.protected.insert(
                        edit,
                        Protection {
                            required: seq,
                            previously_saved: already_saved,
                            ..Default::default()
                        },
                    );
                }
            }
            Detail::Pull(Pull::Preserved) => {
                if let Some(key) = e.file.zip(e.edit)
                    && let Some(guard) = self.protected.get_mut(&key)
                {
                    guard.confirmed = Some(seq);
                }
            }
            // New external input breaks a run of identical recovery attempts.
            Detail::Local(Local::Received(_) | Local::Committed)
            | Detail::Pull(Pull::Change { .. }) => {
                self.last_input = seq;
            }
            _ => {}
        }
    }

    fn push(&mut self, seq: u64, e: Evidence, event: Push, report: &mut Report) {
        if event == Push::Refresh {
            self.refresh.insert(seq);
            return;
        }
        if event == Push::NextEdit {
            if e.cause.is_some_and(|id| self.refresh.remove(&id)) {
                return;
            }
            if let Some(key) = e.cause.and_then(|cause| self.acks.get(&cause))
                && let Some(request) = self.requests.get_mut(key)
                && let Some(next) = e.file.zip(e.edit)
            {
                request.next = Some((seq, next));
            } else {
                report.missing(StaleResult, "No matching delivery for a newer edit");
            }
            return;
        }
        if matches!(event, Push::Acknowledged(_) | Push::AckUnknown) {
            if let Some(key) = e.cause.and_then(|cause| self.acks.remove(&cause))
                && let Some(request) = self.requests.get_mut(&key)
            {
                if request.next.take().is_some() || request.changed.is_some() {
                    report.missing(StaleResult, "Acknowledgement lacks a committed transaction");
                }
                request.changed = None;
            }
            return;
        }
        let Some(key) = e.file.zip(e.submission) else {
            return;
        };
        let request = self.requests.entry(key).or_default();
        match event {
            Push::Journal(push::Journal::Committed) => {
                request.journal.get_or_insert(seq);
                request.edit = e
                    .edit
                    .map(|id| self.reopened.get(&(key.0, id)).copied().unwrap_or(id))
                    .or(request.edit);
            }
            Push::Reopened { submitted: true } => {
                if let (Some(original), Some(edit)) = (request.edit, e.edit) {
                    self.reopened.insert((key.0, edit), original);
                }
                if e.edit.is_some() && request.reopened_as == e.edit {
                    request.preserved = true;
                    if request.attempt.take().is_some() {
                        report.checked(RecoveryProgress);
                    }
                    report.checked(AmbiguousCommit);
                }
            }
            Push::Dispatch { .. } => {
                request.dispatch = Some(seq);
                request.preserved = false;
                request.rejection = None;
                if !request.accepted {
                    request.proof = None;
                }
            }
            Push::Response(Reply::Accepted)
            | Push::ExactEcho
            | Push::History {
                observed: Some(push::History::Exact | push::History::HeadMatch),
                ..
            } => {
                request.proof = Some(seq);
                if request.attempt.take().is_some() {
                    report.checked(RecoveryProgress);
                }
                if !request.accepted {
                    request.accepted = true;
                    if let Some(edit) = request.edit {
                        let first = self.published.entry((key.0, edit)).or_insert((key.1, seq));
                        if first.0 != key.1 {
                            report.found(
                                DuplicatePublication,
                                seq,
                                Some(key.0),
                                request.dispatch,
                                &[first.1, edit],
                                "Distinct accepted requests for one logical edit",
                            );
                        } else {
                            report.checked(DuplicatePublication);
                        }
                    } else {
                        report.missing(
                            DuplicatePublication,
                            "Missing logical edit for an accepted request",
                        );
                    }
                }
            }
            Push::Rejected(_) if !request.accepted => {
                // An expired receipt can turn a retry of a successful request
                // into a stale rejection. The original outcome is still open.
                request.rejection = Some(seq);
                if request.uncertain.is_none() {
                    request.proof = Some(seq);
                }
            }
            Push::ReceiptWindow {
                at: push::CheckAt::AfterReject,
                retained,
            } if !request.accepted => {
                if let Some(rejected) = request.rejection.take() {
                    request.proof = retained.then_some(rejected);
                    if retained && request.attempt.take().is_some() {
                        report.checked(RecoveryProgress);
                    }
                }
            }
            Push::RequestFailure(_) | Push::Response(_) => {
                if request.proof.is_none() {
                    request.uncertain.get_or_insert((request.dispatch, seq));
                }
            }
            Push::FollowUp {
                deleted,
                same_content,
                ..
            } => {
                request.changed = (deleted || !same_content).then_some(seq);
            }
            Push::Acknowledging => {
                request.next = None;
                self.acks.insert(seq, key);
            }
            Push::Recover { .. } => {
                // A lookup or an expired receipt is not proof of acceptance
                // or rejection. Only the observed requeue can preserve it.
                match request.attempt {
                    Some((old, first, last)) if old == event && last > self.last_input => {
                        if first != last {
                            report.found(
                                RecoveryProgress,seq,Some(key.0),request.dispatch,&[first,last],
                                "Three recovery attempts with unchanged inputs and no observed progress",
                            );
                        } else {
                            report.checked(RecoveryProgress);
                        }
                        request.attempt = Some((event, first, seq));
                    }
                    _ => request.attempt = Some((event, seq, seq)),
                }
            }
            _ => {}
        }
    }

    fn effect(&mut self, seq: u64, e: Evidence, effect: Effect, report: &mut Report) {
        match effect {
            Effect::Write(method) => {
                if let Some(edit) = e.file.zip(e.edit)
                    && self.protected.contains_key(&edit)
                {
                    self.writes.insert(seq, (edit, method, None));
                }
            }
            Effect::Destination => {
                if let Some(write) = e.cause.and_then(|id| self.writes.get_mut(&id)) {
                    write.2 = e.path;
                }
            }
            Effect::Written(result) => {
                if let Some((key, method, destination)) =
                    e.cause.and_then(|id| self.writes.remove(&id))
                    && matches!(result, ResultKind::Applied | ResultKind::Verified)
                    && let Some(guard) = self.protected.get_mut(&key)
                    && matches!(
                        method,
                        Method::MoveToCopy | Method::Replace | Method::Remove
                    )
                {
                    guard.written = Some((seq, method, destination));
                }
            }
            Effect::Transaction { members } => {
                self.transactions.insert(
                    seq,
                    Transaction {
                        count: members as usize,
                        ..Default::default()
                    },
                );
            }
            Effect::Before { .. } | Effect::Proposed { .. } => {
                if let Some(tx) = e.cause.and_then(|id| self.transactions.get_mut(&id))
                    && let Some(file) = e.file
                {
                    let map = if matches!(effect, Effect::Before { .. }) {
                        &mut tx.before
                    } else {
                        &mut tx.proposed
                    };
                    if map.insert(file, e).is_some() {
                        tx.invalid = true;
                    } else {
                        self.members += 1;
                    }
                }
            }
            Effect::Stored(result) => {
                let Some(tx) = e.cause.and_then(|id| self.transactions.remove(&id)) else {
                    self.unobserved(report);
                    return;
                };
                self.members -= tx.before.len() + tx.proposed.len();
                match result {
                    ResultKind::Applied if tx.complete() => self.commit(seq, &tx, report),
                    ResultKind::Declined => {
                        // A failed comparison releases only this attempt's
                        // observations. A later retry reads the file again.
                        for (&file, before) in &tx.before {
                            if let Some(submission) = before.submission
                                && let Some(request) = self.requests.get_mut(&(file, submission))
                            {
                                request.next = None;
                                request.changed = None;
                            }
                        }
                    }
                    _ => self.unobserved(report),
                }
            }
            _ => {}
        }
    }

    fn unobserved(&mut self, report: &mut Report) {
        for check in [
            Completion,
            UnsentEdit,
            StaleResult,
            AmbiguousCommit,
            DuplicatePublication,
            RecoveryProgress,
        ] {
            report.missing(check, "Incomplete store transition");
        }
        // An unknown write might have changed ownership. Require fresh
        // provenance before joining a later observation to this file.
        self.requests.clear();
        self.acks.clear();
        self.reopened.clear();
        self.protected.clear();
        self.writes.clear();
    }

    fn commit(&mut self, seq: u64, tx: &Transaction, report: &mut Report) {
        let mut drafts = BTreeSet::new();
        let mut owned = BTreeMap::new();
        for (&file, e) in &tx.proposed {
            self.work.stored(file, e);
            if let Some(edit) = e.edit {
                drafts.insert((file, edit));
                if let Some(path) = e.path {
                    owned.insert(path, file);
                }
            }
        }
        for (&file, old) in &tx.before {
            let next = &tx.proposed[&file];
            let Detail::Effect(Effect::Proposed { phase, .. }) = next.detail else {
                continue;
            };
            if let Some(edit) = old.edit {
                if let Some(submission) = next.submission {
                    let request = self.requests.entry((file, submission)).or_default();
                    request.edit = Some(self.reopened.get(&(file, edit)).copied().unwrap_or(edit));
                    request.journal.get_or_insert(seq);
                }
                if next.edit != Some(edit)
                    && let Some(guard) = self.protected.remove(&(file, edit))
                {
                    guard.check(seq, file, &owned, report);
                }
            }
            if let Some(submission) = old.submission {
                let Some(request) = self.requests.get_mut(&(file, submission)) else {
                    if next.submission != Some(submission) {
                        report.missing(
                            AmbiguousCommit,
                            "Submission predates the retained dispatch history",
                        );
                    }
                    continue;
                };
                if next.submission == Some(submission) {
                    continue;
                }
                if request.proof.is_some() && request.attempt.take().is_some() {
                    report.checked(RecoveryProgress);
                }
                if let Some(observed) = request.changed.take()
                    && request.next.is_none()
                {
                    if let (Some(dispatch), Some(proof)) = (request.dispatch, request.proof)
                        && request.accepted
                        && dispatch < observed
                        && proof < observed
                        && drafts.is_empty()
                    {
                        report.found(
                            StaleResult,
                            seq,
                            Some(file),
                            Some(dispatch),
                            &[proof, observed],
                            "The delivered result cleared the queue despite changed local bytes",
                        );
                    } else {
                        report.missing(
                            StaleResult,
                            "No identity for the edit observed during acknowledgement",
                        );
                    }
                }
                if let Some((observed, edit)) = request.next.take() {
                    if let (Some(dispatch), Some(proof)) = (request.dispatch, request.proof)
                        && request.accepted
                        && dispatch < observed
                        && proof < observed
                    {
                        if !drafts.contains(&edit) {
                            report.found(
                                StaleResult,
                                seq,
                                Some(file),
                                Some(dispatch),
                                &[proof, observed],
                                "The acknowledgement transaction did not queue the newer edit",
                            );
                        } else {
                            report.checked(StaleResult);
                        }
                    } else {
                        report.missing(
                            StaleResult,
                            "Missing delivery or proof before the newer edit",
                        );
                    }
                }
                if let Some((sent, uncertain)) = request.uncertain.take() {
                    if let (Some(journal), Some(dispatch)) = (request.journal, sent)
                        && journal < dispatch
                        && dispatch < uncertain
                    {
                        if request.proof.is_some() {
                            report.checked(AmbiguousCommit);
                        } else if matches!(
                            phase,
                            StorePhase::Clean | StorePhase::Retired | StorePhase::Absent
                        ) {
                            report.found(
                                AmbiguousCommit,seq,Some(file),Some(dispatch),&[journal,uncertain],
                                "An unresolved dispatch lost its journal and draft without a receipt or rejection",
                            );
                        } else if phase == StorePhase::Draft && next.edit.is_some() {
                            request.reopened_as = next.edit;
                        } else {
                            report.missing(
                                AmbiguousCommit,
                                "Cannot establish recovery after replacing a submission",
                            );
                        }
                    } else {
                        report.missing(AmbiguousCommit, "Missing durable journal or dispatch");
                    }
                }
            }
        }
    }
}

impl Protection {
    fn check(self, seq: u64, file: Id, owners: &BTreeMap<Id, Id>, report: &mut Report) {
        let Some((written, method, destination)) = self.written else {
            report.missing(
                UnsentEdit,
                "Conflict protection lacks a verified filesystem receipt",
            );
            return;
        };
        match (method, destination, self.confirmed) {
            (Method::MoveToCopy, Some(path), Some(confirmed)) if written < confirmed => {
                if owners.get(&path).is_some_and(|owner| *owner != file) {
                    report.checked(UnsentEdit);
                } else {
                    report.found(
                        UnsentEdit,
                        seq,
                        Some(file),
                        Some(self.required),
                        &[written, confirmed],
                        "The conflict copy did not receive an independent queued owner",
                    );
                }
            }
            (Method::Replace | Method::Remove, _, None) if !self.previously_saved => {
                report.found(
                    UnsentEdit,
                    seq,
                    Some(file),
                    Some(self.required),
                    &[written],
                    "Replacement retired an unsent edit without the required conflict copy",
                );
            }
            _ => report.missing(
                UnsentEdit,
                "Cannot establish ownership of the protected copy",
            ),
        }
    }
}

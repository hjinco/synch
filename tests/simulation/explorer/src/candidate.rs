//! Generate hypotheses, not a customer vault. Nothing in the archive
//! chooses a path, peer, byte string or number of simulation runs.
use serde::Serialize;
use std::{collections::BTreeMap, fs::File, io::Read};
use sync_simulation_harness::{Fault, UploadStage, World};
use sync_simulation_host::{Result as SimulationResult, replay::reduce_chunks};
use sync_trace::{
    Event, HostEvent,
    archive::{self, MAX_EXPORT, Segment},
    evidence::{
        Detail,
        pull::{Effect, Method, Pull, ResultKind},
        push::{FollowUp, Push, Reply},
    },
    safety::{Audits, Check, Status},
};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Action {
    Edit,
    LoseCommitReplyAndReopen,
    StopBeforeCommit,
    StartWatchers,
    SaveDuringCommit,
    DrainScheduledWork,
    SaveAgain,
    Reopen,
    PublishFromPeer,
    StopAfterWriteAndReopen,
    SyncOnce,
    ReadOnPeer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Symptom {
    LostEdit,
    MissingPublication,
    ExtraPublication,
    WrongHistory,
    Recovered,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Case {
    UncertainUpload { later_save: bool },
    InterruptedDownload,
    InterruptedCommit,
    LateAcknowledgement,
    Conflict,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    hypothesis: Case,
    assumption: &'static str,
    actions: Vec<Action>,
    observed: Symptom,
    expected_violation: Option<Symptom>,
    confirmed: bool,
    minimized: Vec<Action>,
}

#[derive(Default)]
struct Session {
    end: u64,
    epoch: Option<u64>,
    uncertain: Option<(u64, u64)>,
    recovering: Option<(u64, u64)>,
    restored: bool,
    write: Option<(u64, u64)>,
    published: Option<u64>,
    transaction: Option<(u64, u64)>,
    interrupted: Option<u64>,
    conflict: Option<u64>,
    later: bool,
}

impl Session {
    fn see(&mut self, segment: &Segment) {
        if self.end != segment.trace.dropped {
            *self = Self::default();
        }
        for record in &segment.trace.records {
            let epoch = record.after.store_epoch;
            if self.epoch.is_some_and(|old| old != epoch) {
                *self = Self::default();
            }
            self.epoch = Some(epoch);
            let Event::Host(HostEvent::Evidence(e)) = record.event else {
                continue;
            };
            if e.aliases_lost {
                *self = Self::default();
                continue;
            }
            match e.detail {
                Detail::Push(Push::Response(
                    Reply::Unobserved | Reply::NoMemberResult | Reply::Invalid,
                )) => {
                    if self.uncertain.is_none() {
                        self.uncertain = e.file.zip(e.submission);
                    }
                }
                Detail::Push(Push::Recover { upload: true, .. }) => {
                    self.recovering = e.file.zip(e.submission)
                }
                Detail::Push(Push::FollowUp {
                    result: FollowUp::Edit | FollowUp::Create,
                    ..
                }) if e.file.zip(e.submission).is_some() => {
                    let key = e.file.zip(e.submission);
                    self.later |= self.uncertain == key;
                    self.restored |= self.recovering == key;
                }
                Detail::Pull(Pull::Preserve { .. }) => self.conflict = e.file,
                Detail::Effect(Effect::Write(Method::Create | Method::Replace)) => {
                    self.write = e.file.map(|file| (record.seq, file))
                }
                Detail::Effect(Effect::Written(ResultKind::Applied)) => {
                    if let Some((seq, file)) = self.write
                        && e.cause == Some(seq)
                    {
                        self.published = Some(file);
                    }
                }
                Detail::Effect(Effect::Before { .. }) if e.file == self.published => {
                    self.transaction = e.cause.zip(e.file)
                }
                Detail::Effect(Effect::Stored(status)) => {
                    if let Some((seq, file)) = self.transaction
                        && e.cause == Some(seq)
                    {
                        if status == ResultKind::Unknown {
                            self.interrupted = Some(file);
                        }
                        self.transaction = None;
                        self.published = None;
                    }
                }
                _ => {}
            }
        }
        self.end = segment.trace.end;
    }

    fn hypothesis(&self) -> Option<Case> {
        if self.restored && !self.later {
            Some(Case::InterruptedCommit)
        } else if self.uncertain.is_some() {
            Some(Case::UncertainUpload {
                later_save: self.later,
            })
        } else if self.interrupted.is_some() {
            Some(Case::InterruptedDownload)
        } else {
            self.conflict.map(|_| Case::Conflict)
        }
    }
}

pub(super) fn run(file: &str) -> Result<Report, String> {
    let mut bytes = Vec::new();
    File::open(file)
        .and_then(|f| f.take(MAX_EXPORT as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    generate(&bytes)
}

fn generate(bytes: &[u8]) -> Result<Report, String> {
    let mut sessions = BTreeMap::<_, Session>::new();
    let mut audits = Audits::default();
    let mut fallback = None;
    archive::visit(bytes, |segment, _| {
        audits.observe(&segment);
        let session = sessions.entry(segment.manifest.session).or_default();
        session.see(&segment);
        if let Some(case) = session.hypothesis()
            && fallback.is_none_or(|previous: Case| previous.rank() < case.rank())
        {
            fallback = Some(case);
        }
    })
    .map_err(|e| e.to_string())?;
    // Build witnessed cases directly from the checker. Never infer that
    // an earlier upload on the same file was the cause of a violation.
    let safety = audits.finish();
    let witnessed = safety
        .values()
        .flat_map(|report| &report.0)
        .filter_map(|(check, finding)| {
            let first = finding.first.as_ref()?;
            if finding.status != Status::Violation || first.file.is_none() {
                return None;
            }
            let (case, symptom) = match check {
                Check::StaleResult => (Case::LateAcknowledgement, Symptom::LostEdit),
                Check::UnsentEdit => (Case::Conflict, Symptom::LostEdit),
                Check::DuplicatePublication => (
                    Case::UncertainUpload { later_save: false },
                    Symptom::ExtraPublication,
                ),
                _ => return None,
            };
            Some((first.sequence, case, symptom))
        })
        .min_by_key(|(seq, ..)| *seq);
    let (case, expected) = if let Some((_, case, symptom)) = witnessed {
        (case, Some(symptom))
    } else {
        (
            fallback.ok_or("No supported v3 upload, interrupted write or conflict evidence")?,
            None,
        )
    };
    experiment(case, expected).map_err(|e| e.to_string())
}

use Action::*;

impl Case {
    fn rank(self) -> u8 {
        match self {
            Self::UncertainUpload { later_save: true }
            | Self::InterruptedCommit
            | Self::LateAcknowledgement => 3,
            Self::Conflict | Self::InterruptedDownload => 2,
            _ => 1,
        }
    }

    fn actions(self) -> Vec<Action> {
        let mut plan = match self {
            Self::UncertainUpload { later_save } => {
                let mut steps = vec![Edit, LoseCommitReplyAndReopen];
                if later_save {
                    steps.push(SaveAgain);
                }
                steps
            }
            Self::InterruptedDownload => vec![PublishFromPeer, StopAfterWriteAndReopen],
            Self::InterruptedCommit => vec![Edit, StopBeforeCommit, SaveAgain, Reopen],
            Self::LateAcknowledgement => {
                return vec![StartWatchers, Edit, SaveDuringCommit, DrainScheduledWork];
            }
            Self::Conflict => vec![Edit, PublishFromPeer],
        };
        plan.extend([SyncOnce, ReadOnPeer]);
        plan
    }
}

fn experiment(case: Case, expected: Option<Symptom>) -> SimulationResult<Report> {
    let actions = case.actions();
    let observed = simulate(&actions)?;
    let mut minimized = actions.clone();
    // A failure may also occur without the later save, interruption
    // or conflict. Recompute expectations for each reduced public script.
    if !matches!(observed, Symptom::Recovered) {
        reduce_chunks(
            &mut minimized,
            |v| v,
            |v| valid(v),
            |candidate| simulate(candidate).map(|result| result == observed),
        )?;
    }
    let repeated = simulate(&minimized)?;
    if observed != repeated {
        return Err("Unstable simulation outcome".into());
    }
    Ok(Report {
        hypothesis: case,
        assumption: match case {
            Case::UncertainUpload { .. } => {
                "The server accepted a note upload before its reply was lost."
            }
            Case::InterruptedCommit => {
                "The process stopped just before commit and the file changed before recovery."
            }
            Case::LateAcknowledgement => {
                "The file changed while a previously submitted edit was being acknowledged."
            }
            Case::InterruptedDownload => {
                "The file write finished and the process stopped before its store commit."
            }
            Case::Conflict => {
                "Two peers changed the same line while offline and kept conflict copies."
            }
        },
        actions,
        observed,
        expected_violation: expected,
        confirmed: Some(observed) == expected,
        minimized,
    })
}

const NAME: &str = "sample.md";
const EDIT: &[u8] = b"client edit";
const LATE: &[u8] = b"later save";
const REMOTE: &[u8] = b"peer edit";

fn valid(actions: &[Action]) -> bool {
    matches!(
        actions,
        [StartWatchers, Edit, SaveDuringCommit, DrainScheduledWork]
            | [Edit, SyncOnce, ReadOnPeer]
            | [Edit, SaveAgain, SyncOnce, ReadOnPeer]
            | [Edit, LoseCommitReplyAndReopen, SyncOnce, ReadOnPeer]
            | [
                Edit,
                LoseCommitReplyAndReopen,
                SaveAgain,
                SyncOnce,
                ReadOnPeer
            ]
            | [Edit, StopBeforeCommit, Reopen, SyncOnce, ReadOnPeer]
            | [
                Edit,
                StopBeforeCommit,
                SaveAgain,
                Reopen,
                SyncOnce,
                ReadOnPeer
            ]
            | [Edit, PublishFromPeer, SyncOnce, ReadOnPeer]
            | [
                PublishFromPeer,
                StopAfterWriteAndReopen,
                SyncOnce,
                ReadOnPeer
            ]
            | [PublishFromPeer, SyncOnce, ReadOnPeer]
    )
}

fn simulate(actions: &[Action]) -> SimulationResult<Symptom> {
    if !valid(actions) {
        return Err("Invalid synthetic action order".into());
    }
    let mut world = World::pair()?;
    let original = world.seed(&[(NAME, b"base")])?[NAME].clone();
    let start = world.cursor();
    for action in actions {
        match action {
            Edit => world.write(0, NAME, EDIT)?,
            StopBeforeCommit => world.cancel_upload(0, UploadStage::Commit)?,
            StartWatchers => world.start_watching()?,
            SaveDuringCommit => world.save_during_push(0, UploadStage::Commit, NAME, &[LATE])?,
            DrainScheduledWork => world.run_until_idle()?,
            LoseCommitReplyAndReopen => world.interrupt(0, Fault::AfterCommit)?,
            SaveAgain => world.write_unnoticed(0, NAME, LATE),
            Reopen => world.reopen(0)?,
            PublishFromPeer => {
                world.write(1, NAME, REMOTE)?;
                world.push(1)?;
            }
            StopAfterWriteAndReopen => world.interrupt(0, Fault::AfterWrite)?,
            SyncOnce => world.sync_once(0)?,
            ReadOnPeer => world.pull(1)?,
        }
    }
    let conflict = actions.contains(&Edit) && actions.contains(&PublishFromPeer);
    let two = actions.contains(&SaveDuringCommit)
        || actions.contains(&SaveAgain)
            && (actions.contains(&StopBeforeCommit) || actions.contains(&LoseCommitReplyAndReopen));
    let bytes = if actions.contains(&PublishFromPeer) {
        REMOTE
    } else if actions.contains(&SaveDuringCommit) || actions.contains(&SaveAgain) {
        LATE
    } else {
        EDIT
    };
    let extra = u64::from(conflict || two);
    let local = world.files(0);
    let peer = world.files(1);
    if !local.values().any(|content| content == bytes)
        || conflict && !local.values().any(|content| content == EDIT)
    {
        return Ok(Symptom::LostEdit);
    }
    if world.cursor() > start + 1 + extra {
        return Ok(Symptom::ExtraPublication);
    }
    if world.cursor() < start + 1 + extra || peer != local {
        return Ok(Symptom::MissingPublication);
    }
    let mut expected = vec![(NAME, bytes)];
    if conflict {
        let Some(copy) = local.keys().find(|path| path.contains("(conflict ")) else {
            return Ok(Symptom::WrongHistory);
        };
        expected.push((copy.as_str(), EDIT));
    }
    let ids = world.expect_files(&expected)?;
    if ids[NAME] != original {
        return Ok(Symptom::WrongHistory);
    }
    let revision = if two { 3 } else { 2 };
    world.expect_revision(0, &original, revision, Some(NAME))?;
    world.expect_revision(1, &original, revision, Some(NAME))?;
    Ok(Symptom::Recovered)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_trace::{
        Recorder, State,
        archive::Platform,
        evidence::Subject,
        fixture::{self, export, transaction},
    };
    #[test]
    fn public_hypotheses_verify_each_history_without_a_repair_sync() -> SimulationResult<()> {
        for case in [
            Case::UncertainUpload { later_save: true },
            Case::UncertainUpload { later_save: false },
            Case::InterruptedDownload,
            Case::InterruptedCommit,
            Case::LateAcknowledgement,
            Case::Conflict,
        ] {
            let report = experiment(case, Some(Symptom::LostEdit))?;
            assert_eq!(report.observed, Symptom::Recovered, "{case:?}");
            assert!(!report.confirmed);
            assert_eq!(report.minimized, case.actions());
        }
        Ok(())
    }
    #[test]
    fn a_reduced_workflow_can_remove_a_real_edit_or_fault() -> SimulationResult<()> {
        let mut script = Case::UncertainUpload { later_save: true }.actions();
        reduce_chunks(
            &mut script,
            |v| v,
            |v| valid(v),
            |candidate| {
                Ok::<_, sync_simulation_host::Error>(candidate.contains(&LoseCommitReplyAndReopen))
            },
        )?;
        assert_eq!(
            script,
            Case::UncertainUpload { later_save: false }.actions()
        );
        assert_eq!(simulate(&script)?, Symptom::Recovered);
        Ok(())
    }
    #[test]
    fn generate_from_validated_evidence_only() {
        let r = Recorder::new(State::default());
        let scope = r.observer().scope();
        let file = Subject::file("private-name").with_submission("client-id");
        scope.note(file, || Detail::Push(Push::Response(Reply::Unobserved)));
        scope.note(file, || {
            Detail::Push(Push::FollowUp {
                deleted: false,
                same_content: false,
                result: FollowUp::Edit,
            })
        });
        let mut segment = fixture::segment(r.finish(), 9, 9, 1);
        segment.manifest.platform = Platform::Desktop;
        segment.manifest.client = [1; 3];
        let mut bytes = export(&segment);
        let report = generate(&bytes).unwrap();
        assert_eq!(
            report.hypothesis,
            Case::UncertainUpload { later_save: true }
        );
        assert_eq!(report.observed, Symptom::Recovered);
        assert!(!serde_json::to_string(&report).unwrap().contains("private"));
        bytes.pop();
        assert!(generate(&bytes).is_err());

        // A benign uncertain submission on a different file must not mask
        // the later verified loss of a protected conflict copy.
        let recorder = Recorder::new(State::default());
        let scope = recorder.observer().scope();
        scope.note(file, || Detail::Push(Push::Response(Reply::Unobserved)));
        let edit = Subject::file("another").with_edit("draft");
        scope.note(edit, || {
            Detail::Pull(Pull::Preserve {
                already_saved: false,
            })
        });
        let id = scope.note(edit, || Detail::Effect(Effect::Write(Method::Replace)));
        scope.note(Subject::default().because(id), || {
            Detail::Effect(Effect::Written(ResultKind::Applied))
        });
        transaction(
            &scope,
            edit,
            Subject::file("another"),
            true,
            ResultKind::Applied,
        );
        segment.trace = recorder.finish();
        let report = generate(&export(&segment)).unwrap();
        assert_eq!(report.hypothesis, Case::Conflict);
        assert_eq!(report.expected_violation, Some(Symptom::LostEdit));
        assert!(!report.confirmed);
    }
}

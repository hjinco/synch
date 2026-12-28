//! Build synthetic traces through the normal recorder and binary codec.
use crate::{
    Scope, Trace,
    archive::{Archive, Manifest, Platform, Protocol, Segment},
    evidence::{
        Detail, Subject,
        pull::{Effect, ResultKind, StorePhase},
    },
    safety::{Audits, Report},
};

pub fn segment(trace: Trace, session: u8, engine: u64, features: u32) -> Segment {
    Segment {
        manifest: Manifest {
            session: [session; 16],
            engine,
            client: [1, 2, 3],
            platform: Platform::Test,
            protocol: Protocol::V3,
            features,
        },
        trace,
        closed: true,
    }
}

pub fn export(segment: &Segment) -> Vec<u8> {
    let mut archive = Archive::default();
    archive.append(&segment.encode().unwrap(), true).unwrap();
    archive.finish().unwrap()
}

pub fn audit<'a>(parts: impl IntoIterator<Item = &'a Segment>) -> Report {
    let mut audits = Audits::default();
    let mut parts = parts.into_iter().peekable();
    let session = parts.peek().unwrap().manifest.session;
    for segment in parts {
        audits.observe(segment);
    }
    let mut reports = audits.finish();
    assert_eq!(reports.len(), 1);
    reports.remove(&session).unwrap()
}

fn phase(subject: Subject<'_>) -> StorePhase {
    if subject.edit.is_some() {
        StorePhase::Draft
    } else if subject.submission.is_some() {
        StorePhase::Submitted
    } else {
        StorePhase::Clean
    }
}

/// One non-journaled entry. Return the sequence of the witnessed result.
pub fn transaction(
    scope: &Scope,
    before: Subject<'_>,
    after: Subject<'_>,
    advanced: bool,
    outcome: ResultKind,
) -> u64 {
    let tx = scope.note(Subject::default(), || {
        Detail::Effect(Effect::Transaction { members: 1 })
    });
    scope.note(before.because(tx), || {
        Detail::Effect(Effect::Before {
            phase: phase(before),
            journal: false,
        })
    });
    scope.note(after.because(tx), || {
        Detail::Effect(Effect::Proposed {
            phase: phase(after),
            journal: false,
            advanced,
        })
    });
    scope
        .note(Subject::default().because(tx), || {
            Detail::Effect(Effect::Stored(outcome))
        })
        .unwrap()
}

use super::{changes::pair, recovery::interrupt, *};
use crate::analysis::{analyze, evidence};
use sync_trace::{
    Recorder,
    archive::Segment,
    evidence::{
        Detail,
        pull::{Effect, Method, Pull, ResultKind},
    },
};

fn exported(recorder: Recorder) -> Segment {
    let mut segment = crate::test_support::trace_segment(recorder.finish(), 1);
    segment.manifest.client = [1, 0, 0];
    let bytes = segment.encode().unwrap();
    for needle in [
        PATH,
        "second",
        "my private changes",
        &id(2).to_string(),
        &digest(&FileDigest::of(b"second").sha256),
    ] {
        assert!(!bytes.windows(needle.len()).any(|b| b == needle.as_bytes()));
    }
    let segment = Segment::decode(&bytes).unwrap();
    let report = analyze(&segment, 0, true);
    assert_eq!(report.download.status, "matched", "{:?}", report.download);
    assert_eq!(report.effects.status, "observed");
    segment
}

fn effects(segment: &Segment) -> Vec<Effect> {
    evidence(&segment.trace)
        .filter_map(|(_, e)| match e.detail {
            Detail::Effect(t) => Some(t),
            _ => None,
        })
        .collect()
}

#[test]
fn file_written_before_store_failure_recovers_without_a_second_write() {
    let (a, mut b) = pair();
    a.push(1, b"second").unwrap();
    let trace = b.start_trace();
    let mut next = interrupt(&b, false);
    assert_eq!(next.received(), b"second");
    let report = exported(trace);
    let events = effects(&report);
    let published = events
        .iter()
        .position(|e| *e == Effect::Written(ResultKind::Applied))
        .unwrap();
    assert!(events[..published].contains(&Effect::Stored(ResultKind::Applied)));
    assert!(events[published..].contains(&Effect::Stored(ResultKind::Unknown)));
    assert!(!events.contains(&Effect::Checkpoint(ResultKind::Applied)));
    let server = &a.0.server;
    let trace = next.start_trace();
    server.page(34, true);
    block_on(next.queue().pull(None)).unwrap();
    let recovered = exported(trace);
    let events = effects(&recovered);
    assert!(!events.iter().any(|e| matches!(e, Effect::Write(_))));
    assert!(events.contains(&Effect::Stored(ResultKind::Applied)));
    assert!(events.contains(&Effect::Checkpoint(ResultKind::Applied)));
    assert_eq!(next.state().base.revision, 2);
    let independent = Client::new(server);
    server.page(34, true);
    block_on(independent.queue().pull(None)).unwrap();
    assert_eq!(independent.received(), b"second");
    assert_eq!(next.state().base, independent.state().base);
    assert_eq!(next.received(), independent.received());
}

#[test]
fn saves_on_either_side_of_a_download_have_distinct_protection_evidence() {
    for before in [true, false] {
        let (a, mut b) = pair();
        b.writer().compare_bytes.set(true);
        let trace = b.start_trace();
        a.push(1, b"second").unwrap();
        if before {
            b.edit(b"my private changes");
        }
        a.0.server.page(34, true);
        block_on(b.queue().pull(None)).unwrap();
        if !before {
            b.edit(b"my private changes");
        }
        let report = exported(trace);
        let safety = sync_trace::fixture::audit([&report]);
        assert!(!safety.violated(), "{safety:?}");
        if before {
            assert_eq!(
                safety.0[&sync_trace::safety::Check::UnsentEdit].checked,
                1,
                "{safety:?}"
            );
        }
        let events = effects(&report);
        assert_eq!(
            events.contains(&Effect::Written(ResultKind::Verified)),
            before,
            "{events:?}"
        );
        assert_eq!(
            events.contains(&Effect::Write(Method::MoveToCopy)),
            before,
            "{events:?}"
        );
        assert_eq!(
            evidence(&report.trace).any(|(_, e)| matches!(e.detail, Detail::Pull(Pull::Preserved))),
            before
        );
        assert!(
            events.contains(&Effect::Checkpoint(ResultKind::Applied)),
            "before={before}: {events:?}"
        );
        assert_eq!(b.state().base.revision, 2);
        assert!(
            b.writer()
                .files
                .borrow()
                .values()
                .any(|v| v == b"my private changes")
        );
        if before {
            assert_eq!(b.received(), b"second");
        } else {
            assert!(b.state().dirty.unwrap().queued_block());
            assert_eq!(b.received(), b"my private changes");
        }
    }
}

#[test]
fn a_changed_plan_diverges_and_a_missing_comparison_is_partial() {
    use sync_trace::{Event, File, HostEvent};
    let (a, mut b) = pair();
    let trace = b.start_trace();
    b.edit(b"my private changes");
    a.push(1, b"second").unwrap();
    a.0.server.page(34, true);
    block_on(b.queue().pull(None)).unwrap();
    let mut capture = exported(trace);
    let mutate = |segment: &mut Segment, remove: bool| {
        for record in &mut segment.trace.records {
            if let Event::Host(HostEvent::Evidence(e)) = &mut record.event
                && let Detail::Pull(Pull::Change {
                    compare, result, ..
                }) = &mut e.detail
            {
                assert!(compare.is_some());
                if remove {
                    *compare = None;
                } else {
                    *result = File::Done;
                }
                return record.seq;
            }
        }
        panic!("Missing incoming change")
    };
    let seq = mutate(&mut capture, false);
    let divergence = analyze(&capture, 0, true).download;
    assert_eq!(divergence.status, "diverged");
    assert_eq!(
        divergence.first_difference.unwrap().sequence,
        seq.to_string()
    );
    assert_eq!(mutate(&mut capture, true), seq);
    let missing = analyze(&capture, 0, true).download;
    assert_eq!(missing.status, "partial");
    assert_eq!(missing.issue, Some("Missing incoming comparison"));
}

#[test]
fn a_staging_disk_error_is_observed_without_any_install_receipt() {
    use sync_trace::evidence::pull::{Availability, Outcome};
    let (a, mut client) = pair();
    let server = &a.0.server;
    let cursor = client.0.cursor.get();
    let trace = client.start_trace();
    a.push(1, b"second").unwrap();
    server.page(34, true);
    server.download_error.set(Some("disk full"));
    block_on(client.queue().pull(None)).unwrap();
    assert_eq!(client.0.deferral.get(), Some(InstallDeferral::DiskFull));
    assert_eq!(client.0.cursor.get(), cursor);
    let log = trace.finish();
    let events: Vec<_> = evidence(&log)
        .filter_map(|(_, e)| match e.detail {
            Detail::Pull(Pull::Resource(Availability::DiskPressure)) => Some((e.file, 0)),
            Detail::Pull(Pull::Result(Outcome::Deferred)) => Some((e.file, 1)),
            Detail::Pull(Pull::Result(_))
            | Detail::Effect(Effect::Written(ResultKind::Applied)) => Some((e.file, 2)),
            _ => None,
        })
        .collect();
    assert!(
        matches!(events.as_slice(),[(Some(a),0),(Some(b),1)] if a==b),
        "{events:?}"
    );
}

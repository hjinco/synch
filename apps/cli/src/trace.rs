//! Inspection and replay never open app data or a vault.
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{self, Read, Write},
    path::PathBuf,
};
use sync_runtime::analysis;
use sync_runtime::driver::{ENGINE_ID, SCHEDULER, replay};
use sync_trace::{
    Divergence,
    archive::{self, Error, MAX_EXPORT, Segment},
};

#[derive(clap::Subcommand)]
pub enum Command {
    /// Read a local export without running decisions
    Inspect(Options),
    /// Replay compatible decisions offline using this binary
    Replay(Options),
    /// Export local recordings to a new file. Does not enable recording.
    Export { file: PathBuf },
    /// Delete local recordings for this vault directory, including prior connections
    Clear {
        #[arg(long, required = true)]
        confirm: bool,
    },
}

#[derive(clap::Args)]
pub struct Options {
    file: PathBuf,
    /// Print a machine-readable report
    #[arg(long)]
    json: bool,
}

fn destination(
    file: &std::path::Path,
    vault: &std::path::Path,
    data: &std::path::Path,
) -> Result<PathBuf> {
    let name = file
        .file_name()
        .ok_or_else(|| anyhow::anyhow!("Expected an export filename"))?;
    let parent = file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| std::path::Path::new("."))
        .canonicalize()?;
    for ancestor in parent.ancestors() {
        ensure!(
            !same_file::is_same_file(ancestor, vault)? && !same_file::is_same_file(ancestor, data)?,
            "Choose an export location outside the vault and Synch data directory"
        );
    }
    Ok(parent.join(name))
}

pub fn run(command: Command, vault: &std::path::Path) -> Result<()> {
    let (opts, execute) = match command {
        Command::Inspect(opts) => (opts, false),
        Command::Replay(opts) => (opts, true),
        Command::Export { file } => {
            let root = sync_native::app_data::AppData::locate()?;
            let replica = root
                .lookup(vault)?
                .ok_or_else(|| anyhow::anyhow!("No local replica"))?;
            let file = destination(&file, vault, root.path())?;
            let bytes = replica.export_trace()?;
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            let mut output = options.open(file)?;
            output.write_all(&bytes)?;
            output.sync_all()?;
            return Ok(());
        }
        Command::Clear { confirm } => {
            ensure!(confirm, "Deletion requires --confirm");
            sync_native::app_data::AppData::locate()?.clear_traces(vault)?;
            return Ok(());
        }
    };
    let mut bytes = Vec::new();
    File::open(opts.file)?
        .take(MAX_EXPORT as u64 + 1)
        .read_to_end(&mut bytes)?;
    let mut stdout = io::BufWriter::new(io::stdout().lock());
    let result = report(&bytes, execute, opts.json, &mut stdout);
    stdout.flush()?;
    result
}

#[derive(Default)]
struct Session {
    end: u64,
    after_gap: u64,
    durable: Option<u64>,
    blocked: bool,
    closed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Coverage {
    session: String,
    engine: String,
    platform: archive::Platform,
    protocol: archive::Protocol,
    client: [u32; 3],
    features: u32,
    after: String,
    through: String,
    durable_through: Option<String>,
    missing: Option<[String; 2]>,
    closed: bool,
    decisions: usize,
    observations: usize,
    scheduler: &'static str,
    #[serde(flatten)]
    files: analysis::Coverage,
    issue: Option<String>,
    first_difference: Option<Value>,
}

fn coverage(s: &mut Session, segment: &Segment, durable: bool, execute: bool) -> Coverage {
    let trace = &segment.trace;
    let manifest = segment.manifest;
    let missing =
        (s.end < trace.dropped).then(|| [(s.end + 1).to_string(), trace.dropped.to_string()]);
    if missing.is_some() {
        s.blocked = false;
        s.after_gap = trace.dropped;
    }
    if durable {
        s.durable = Some(trace.end);
    }
    s.end = trace.end;
    s.closed = segment.closed;
    let decisions = trace
        .records
        .iter()
        .filter(|r| r.event.operation().is_some())
        .count();
    let files = analysis::analyze(segment, s.after_gap, execute);
    let mut issue = None;
    let mut first_difference = None;
    let scheduler = if !execute {
        "inspected"
    } else if decisions == 0
        && !trace.records.is_empty()
        && trace.records.iter().all(|r| {
            matches!(
                r.event,
                sync_trace::Event::Host(sync_trace::HostEvent::Startup(_))
            )
        })
    {
        "startup"
    } else if manifest.engine != ENGINE_ID || manifest.features & SCHEDULER == 0 {
        issue = Some("No matching local scheduler".to_owned());
        "unsupported"
    } else if s.blocked {
        issue = Some("Depends on a previous mismatch".to_owned());
        "partial"
    } else if segment.closed && trace.records.is_empty() {
        "closed"
    } else if decisions == 0 && files.families().any(|(_, f)| f.status != "unobserved") {
        "unobserved"
    } else if decisions == 0 {
        issue = Some("No scheduler decisions in this segment".to_owned());
        "partial"
    } else {
        match replay(trace) {
            Ok(_) => "matched",
            Err(err) => {
                s.blocked = true;
                issue = Some(err.to_string());
                if let Divergence::Decision { expected, actual } = err {
                    first_difference = Some(json!({"sequence": expected.seq.to_string(),
                        "expected": expected, "actual": actual}));
                    "diverged"
                } else {
                    "partial"
                }
            }
        }
    };
    Coverage {
        session: format!("{:032x}", u128::from_be_bytes(manifest.session)),
        engine: format!("{:016x}", manifest.engine),
        platform: manifest.platform,
        protocol: manifest.protocol,
        client: manifest.client,
        features: manifest.features,
        after: trace.dropped.to_string(),
        through: trace.end.to_string(),
        durable_through: s.durable.map(|v| v.to_string()),
        missing,
        closed: segment.closed,
        decisions,
        observations: trace.records.len() - decisions,
        scheduler,
        files,
        issue,
        first_difference,
    }
}

fn render(
    out: &mut impl Write,
    segment: &Segment,
    c: &Coverage,
    json: bool,
    first: bool,
) -> Result<()> {
    let inspect = c.scheduler == "inspected";
    if json {
        if !first {
            write!(out, ",")?;
        }
        let mut value = serde_json::to_value(c)?;
        if inspect {
            value["trace"] = serde_json::to_value(&segment.trace)?;
        } else {
            value["startup"] = Value::Array(
                analysis::startup(&segment.trace)
                    .map(|(seq, stage)| json!({"sequence":seq.to_string(),"stage":stage}))
                    .collect(),
            );
            value["timeline"] = Value::Array(
                analysis::evidence(&segment.trace)
                    .map(|(seq, event)| json!({"sequence": seq.to_string(), "event": event}))
                    .collect(),
            );
        }
        analysis::portable(&mut value);
        serde_json::to_writer(out, &value)?;
    } else {
        writeln!(
            out,
            "Session {}  {:?} {:?}  engine {}",
            c.session, c.platform, c.protocol, c.engine
        )?;
        if let Some([from, through]) = &c.missing {
            writeln!(out, "Missing #{from}–{through}")?;
        }
        writeln!(
            out,
            "After #{} through #{}  durable through {}  {}",
            c.after,
            c.through,
            c.durable_through.as_deref().unwrap_or("unknown"),
            if c.closed { "closed" } else { "open segment" }
        )?;
        writeln!(
            out,
            "Scheduler {}  {} decisions, {} observations (timers and I/O observed only)",
            c.scheduler, c.decisions, c.observations
        )?;
        writeln!(
            out,
            "Watcher {} in this range. Watcher outcomes, path rules and host reads are observations.",
            c.files.watcher
        )?;
        for (name, family) in c.files.families() {
            writeln!(
                out,
                "{name} {}  {} decisions, {} observations",
                family.status, family.decisions, family.observations
            )?;
            if let Some(reason) = family.issue {
                writeln!(out, "{reason}")?;
            }
            if let Some(diff) = &family.first_difference {
                writeln!(
                    out,
                    "#{}  expected {:?}, got {:?}",
                    diff.sequence, diff.expected, diff.actual
                )?;
            }
        }
        if c.files.effects.status != "unobserved" {
            let t = &c.files.transfers;
            writeln!(
                out,
                "Observed transfer starts on {:?}  v2 {}  v3 {}",
                c.platform, t.v2_started, t.v3_started
            )?;
            writeln!(
                out,
                "{} file writes, {} verified moves (including retries), {} v3 store transactions, {} cursor saves, {} uncertain results",
                t.file_writes,
                t.verified_moves,
                t.committed_transactions,
                t.checkpoints,
                t.uncertain_results
            )?;
        }
        if c.files.upload.status != "unobserved" {
            let u = &c.files.upload_events;
            writeln!(
                out,
                "Submission identity across sessions is unproven. Each store change resets the aliases."
            )?;
            writeln!(
                out,
                "{} dispatches, {} accepted replies, {} explicit rejections, {} replies unobserved, {} invalid replies",
                u.dispatched, u.accepted, u.rejected, u.no_reply, u.invalid_reply
            )?;
            writeln!(
                out,
                "{} request errors, {} missing member decisions, {} ignored late replies, {} exact echoes",
                u.request_errors, u.no_member_result, u.ignored, u.exact_echoes
            )?;
            writeln!(
                out,
                "{} receipt retries selected, {} requeues, {} acknowledgements left a later edit queued",
                u.checked_retries, u.reopened, u.later_edit_queued
            )?;
        }
        if !inspect {
            for (seq, stage) in analysis::startup(&segment.trace) {
                writeln!(out, "#{seq}  Startup {stage:?}")?;
            }
            for (seq, event) in analysis::evidence(&segment.trace) {
                write!(out, "#{seq}")?;
                for (prefix, id) in [
                    ("from #", event.cause),
                    ("F", event.file),
                    ("P", event.path),
                    ("E", event.edit),
                    ("S", event.submission),
                ] {
                    if let Some(id) = id {
                        write!(out, "  {prefix}{id}")?;
                    }
                }
                writeln!(out, "  {:?}", event.detail)?;
            }
        }
        if let Some(reason) = &c.issue {
            writeln!(out, "{reason}")?;
        }
        if inspect {
            writeln!(out, "Checkpoint {:?}", segment.trace.initial)?;
            for record in &segment.trace.records {
                writeln!(out, "#{}  {:?}", record.seq, record.event)?;
            }
        }
    }
    Ok(())
}

fn report(bytes: &[u8], execute: bool, json: bool, out: &mut impl Write) -> Result<()> {
    let mut sessions = BTreeMap::<_, Session>::new();
    let mut audits = sync_trace::safety::Audits::default();
    let mut first = true;
    let mut written = Ok(());
    let mut incomplete = false;
    let mut failures = false;
    let mut verified = false;
    let result = archive::visit(bytes, |segment, durable| {
        if written.is_err() {
            return;
        }
        audits.observe(&segment);
        let state = sessions.entry(segment.manifest.session).or_default();
        let c = coverage(state, &segment, durable, execute);
        verified |= c.scheduler == "matched";
        incomplete |= c.missing.is_some()
            || execute && !matches!(c.scheduler, "matched" | "closed" | "unobserved" | "startup");
        failures |= matches!(c.scheduler, "unsupported" | "diverged");
        for (_, family) in c.files.families() {
            verified |= family.decisions > 0;
            failures |= family.failure();
            incomplete |= family.issue.is_some() || family.failure();
        }
        if first && json {
            written = write!(out, "{{\"segments\":[").map_err(Into::into);
        }
        if written.is_ok() {
            written = render(out, &segment, &c, json, first);
        }
        first = false;
    });
    written?;
    if let Err(e) = result {
        if json {
            let status = if matches!(e, Error::Unsupported(_)) {
                "unsupported"
            } else {
                "invalid"
            };
            writeln!(out, "{}", json!({"status":status,"reason":e.to_string()}))?;
        }
        return Err(e.into());
    }
    if first && json {
        write!(out, "{{\"segments\":[")?;
    }
    let mut open = Vec::new();
    for (key, state) in &sessions {
        if !state.closed {
            open.push(format!("{:032x}", u128::from_be_bytes(*key)));
        }
    }
    incomplete |= first || !open.is_empty() || execute && !verified;
    let checks = audits.finish();
    let unsafe_outcome = checks.values().any(|report| report.violated());
    if json {
        write!(out, "],\"safety\":{{")?;
    }
    for (index, (key, report)) in checks.iter().enumerate() {
        let id = u128::from_be_bytes(*key);
        if json {
            if index > 0 {
                write!(out, ",")?;
            }
            write!(out, "\"{id:032x}\":")?;
            let mut value = serde_json::to_value(report)?;
            analysis::portable(&mut value);
            serde_json::to_writer(&mut *out, &value)?;
        } else {
            writeln!(out, "Independent safety checks for session {id:032x}")?;
            for (check, finding) in &report.0 {
                writeln!(
                    out,
                    "  {check:?}  {:?}  {} checks",
                    finding.status, finding.checked
                )?;
                if let Some(first) = &finding.first {
                    writeln!(
                        out,
                        "    First evidence #{}  {}  related {:?}",
                        first.sequence, first.reason, first.related
                    )?;
                    if let Some(cause) = first.possible_cause {
                        writeln!(out, "    Possible earlier cause #{cause}")?;
                    }
                }
                for missing in &finding.missing {
                    writeln!(out, "    Missing evidence  {missing}")?;
                }
            }
        }
    }
    if json {
        writeln!(
            out,
            "}},\"unsafeOutcome\":{unsafe_outcome},\"openSessions\":{},\"incomplete\":{incomplete}}}",
            serde_json::to_string(&open)?
        )?;
    } else {
        for session in open {
            writeln!(out, "Session {session} has an unknown tail")?;
        }
        if first {
            writeln!(out, "No recorded sessions")?;
        }
    }
    ensure!(
        !execute || !unsafe_outcome,
        "Trace contains a witnessed safety violation"
    );
    ensure!(!execute || verified || failures, "No decisions verified");
    ensure!(
        !failures,
        "Trace replay diverged or requires another engine"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_trace::{
        Event, Recorder, State,
        archive::{Archive, Platform},
        fixture::{self, export, transaction},
    };

    fn segment(recorder: Recorder) -> Segment {
        let mut segment = fixture::segment(
            recorder.finish(),
            7,
            ENGINE_ID,
            sync_runtime::driver::FEATURES,
        );
        segment.manifest.client = [0; 3];
        segment.manifest.platform = Platform::Cli;
        segment
    }

    fn started(accepted: bool) -> Recorder {
        let mut state = State::default();
        let recorder = Recorder::new(state);
        state.control.connection = sync_trace::Connection::Starting;
        state.control.generation = 1;
        recorder.record(Event::Start { accepted }, state);
        recorder
    }

    fn json_report(bytes: &[u8], replay: bool) -> (Result<()>, Value) {
        let mut out = Vec::new();
        let result = report(bytes, replay, true, &mut out);
        (result, serde_json::from_slice(&out).unwrap())
    }

    #[test]
    fn a_matching_replay_does_not_certify_retiring_a_lost_request() {
        use sync_trace::evidence::{
            Detail, Subject,
            pull::ResultKind,
            push::{Journal, Push, Reply},
        };
        for (complete, violated) in [(true, true), (false, false)] {
            let recorder = started(true);
            let scope = recorder.observer().scope();
            let file = Subject::file("personal");
            let request = file.with_submission("server request");
            if complete {
                scope.note(request.with_edit("edit"), || {
                    Detail::Push(Push::Journal(Journal::Committed))
                });
            }
            scope.note(request, || Detail::Push(Push::Dispatch { batch: true }));
            scope.note(request, || Detail::Push(Push::Response(Reply::Unobserved)));
            transaction(&scope, request, file, false, ResultKind::Applied);
            let bytes = export(&segment(recorder));
            let (result, json) = json_report(&bytes, true);
            assert_eq!(result.is_err(), violated);
            assert_eq!(json["segments"][0]["scheduler"], "matched");
            assert_eq!(json["unsafeOutcome"], violated);
            let finding = &json["safety"]["07".repeat(16)]["ambiguous-commit"];
            assert_eq!(
                finding["status"],
                if violated {
                    "violation"
                } else {
                    "inconclusive"
                }
            );
            if violated {
                assert_eq!(finding["first"]["sequence"], 8);
                assert_eq!(finding["first"]["possibleCause"], 3);
            }
            let mut inspect = Vec::new();
            report(&bytes, false, false, &mut inspect).unwrap();
            assert!(
                String::from_utf8(inspect)
                    .unwrap()
                    .contains("Independent safety checks")
            );
        }
    }

    #[test]
    fn refuses_export_under_the_vault_or_private_state() {
        let root = tempfile::tempdir().unwrap();
        let vault = root.path().join("vault");
        let data = root.path().join("data");
        for path in [&vault, &data] {
            std::fs::create_dir_all(path.join("child")).unwrap();
            assert!(destination(&path.join("child/log.bin"), &vault, &data).is_err());
        }
        #[cfg(unix)]
        {
            let link = root.path().join("link");
            std::os::unix::fs::symlink(&vault, &link).unwrap();
            assert!(destination(&link.join("log.bin"), &vault, &data).is_err());
        }
        assert!(destination(&root.path().join("log.bin"), &vault, &data).is_ok());
    }

    fn sample(bad: bool, engine: u64) -> Vec<u8> {
        let mut segment = segment(started(!bad));
        segment.manifest.engine = engine;
        segment.manifest.features = SCHEDULER;
        segment.manifest.client = [0, 1, 0];
        segment.closed = false;
        let mut archive = Archive::default();
        archive.append(&segment.encode().unwrap(), true).unwrap();
        segment.trace.initial = segment.trace.records[0].after;
        segment.trace.dropped = 1;
        segment.trace.end = 2;
        segment.trace.records[0].seq = 2;
        segment.trace.records[0].event = Event::Start { accepted: false };
        segment.closed = true;
        archive.append(&segment.encode().unwrap(), false).unwrap();
        archive.finish().unwrap()
    }

    #[test]
    fn local_coverage_does_not_claim_watcher_receipt_or_extrapolate_missing_inputs() {
        use sync_trace::evidence::{Comparison, Local, Read, Source, Subject};
        let sample = |event: Local| {
            let recorder = Recorder::new(State::default());
            let scope = recorder.observer().scope();
            scope.local(Subject::path("personal.md"), Local::Rule { included: true });
            scope.local(Subject::path("personal.md"), event);
            let bytes = export(&segment(recorder));
            let mut out = Vec::new();
            let result = report(&bytes, true, true, &mut out);
            assert!(!String::from_utf8_lossy(&out).contains("personal"));
            let json: Value = serde_json::from_slice(&out).unwrap();
            assert_eq!(json["segments"][0]["watcher"], "unobserved");
            assert_eq!(json["segments"][0]["scheduler"], "unobserved");
            assert_eq!(json["segments"][0]["timeline"].as_array().unwrap().len(), 2);
            (json["segments"][0]["local"].clone(), result)
        };
        let (observed, error) = sample(Local::Result {
            decision: sync_trace::evidence::Decision::Suppressed,
            schedules: false,
        });
        assert!(error.is_err());
        assert_eq!(observed["status"], "observed");
        assert_eq!(observed["decisions"], 0);
        let compare = |result| Local::Compare {
            same_content: false,
            same_stat: Some(true),
            same_target: true,
            pending_matches: true,
            result,
        };
        let (local, ok) = sample(compare(Comparison::Edit));
        ok.unwrap();
        assert_eq!(local["status"], "matched");
        assert_eq!(local["decisions"], 1);
        assert_eq!(local["observations"], 1);
        let (bad, error) = sample(compare(Comparison::Duplicate));
        assert!(error.is_err());
        assert_eq!(bad["status"], "diverged");
        assert_eq!(bad["firstDifference"]["sequence"], "2");
        let (partial, error) = sample(Local::ReadSource {
            source: Source::Owned,
            cache: None,
            capacity: None,
            result: Read::Hash,
        });
        assert!(error.is_err());
        assert_eq!(partial["status"], "partial");
    }

    #[test]
    fn empty_and_observation_only_inputs_cannot_pass_replay() {
        let recorder = Recorder::new(State::default());
        recorder
            .observer()
            .observe(sync_trace::HostEvent::Recover { count: 1 });
        let mut observation = segment(recorder);
        observation.manifest.features = SCHEDULER;
        observation.manifest.client = [0, 1, 0];
        for bytes in [Archive::default().finish().unwrap(), export(&observation)] {
            let (result, json) = json_report(&bytes, true);
            assert!(result.is_err());
            assert_eq!(json["incomplete"], true);
        }
    }

    #[test]
    fn inspection_never_executes_even_on_an_unknown_build() {
        let (result, json) = json_report(&sample(true, 0), false);
        result.unwrap();
        let s = &json["segments"];
        assert_eq!(s[0]["scheduler"], "inspected");
        assert!(s[1]["trace"]["initial"].is_object());
        assert_eq!(s[1]["durableThrough"], "1");
        assert_eq!(json["openSessions"], json!([]));
    }

    #[test]
    fn replay_reports_divergence_at_first_sequence_and_skips_dependents() {
        for (bad, engine, wanted) in [
            (true, ENGINE_ID, "diverged"),
            (false, ENGINE_ID, "matched"),
            (false, 0, "unsupported"),
        ] {
            let (result, json) = json_report(&sample(bad, engine), true);
            assert_eq!(result.is_ok(), wanted == "matched");
            let s = &json["segments"];
            assert_eq!(s[0]["scheduler"], wanted);
            if bad {
                assert_eq!(s[0]["firstDifference"]["sequence"], "1");
                assert_eq!(s[1]["scheduler"], "partial");
            }
        }
        let (result, json) = json_report(&[1, 2, 3], true);
        assert!(result.is_err());
        assert_eq!(json["status"], "invalid");
    }
}

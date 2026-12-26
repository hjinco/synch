//! Chrome Trace Event JSON for Perfetto. Stream the file separately from the
//! small worker reply. Only the typed observations can reach this serializer.
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{self, Write},
};
use sync_simulation_host::trace::{Kind, Operation, Phase, Trace};

/// Wall time with at least one outstanding request, counting concurrent
/// operations on a resource only once. These are virtual I/O spans. CPU
/// polling and API IPC use a different clock.
#[derive(Default)]
struct Occupancy {
    disk: f64,
    network: f64,
    overlap: f64,
}

fn occupancy(operations: &[Operation]) -> Occupancy {
    let mut edges = Vec::new();
    for op in operations
        .iter()
        .filter(|op| op.phase == Phase::Measurement)
    {
        let Some(start) = op.started else { continue };
        if start >= op.finished {
            continue;
        }
        let lane = match op.kind {
            Kind::Stat | Kind::Read | Kind::Write => 0,
            Kind::Page | Kind::Upload | Kind::Download | Kind::Control | Kind::Commit => 1,
            _ => continue,
        };
        edges.push((start, lane, 1));
        edges.push((op.finished, lane, -1));
    }
    edges.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
    let mut totals = Occupancy::default();
    let mut active = [0, 0];
    let mut previous = 0.;
    for (time, lane, change) in edges {
        let elapsed = time - previous;
        if active[0] > 0 {
            totals.disk += elapsed;
        }
        if active[1] > 0 {
            totals.network += elapsed;
        }
        if active[0] > 0 && active[1] > 0 {
            totals.overlap += elapsed;
        }
        previous = time;
        active[lane] += change;
    }
    totals
}

// The log is in dispatch order. A predecessor has already finished when
// its child is queued. Walk backwards only from the longest observed chain.
fn summarize(operations: &[Operation]) -> (Value, Vec<bool>) {
    let mut path = vec![0.; operations.len()];
    let mut critical = vec![false; operations.len()];
    let (mut longest, mut tip) = (0., None);
    let (mut queue, mut service, mut poll, mut ipc) = (0., 0., 0., 0.);
    let mut cancelled = 0;
    for (i, op) in operations.iter().enumerate() {
        if op.phase != Phase::Measurement {
            continue;
        }
        let start = op.started.unwrap_or(op.finished);
        let active = op.finished - start;
        if op.kind.host() {
            match op.kind {
                Kind::CpuPoll => poll += active,
                Kind::ApiIpc => ipc += active,
                _ => {}
            }
            continue;
        }
        // The server interval is contained in its parent request. It has
        // independent queue and service totals in the resource report.
        if op.kind == Kind::Server {
            continue;
        }
        if !op.completed {
            cancelled += 1;
        }
        queue += start - op.queued;
        service += active;
        path[i] = op.predecessor.map_or(0., |p| path[p]) + (op.finished - op.queued);
        if path[i] > longest {
            longest = path[i];
            tip = Some(i);
        }
    }
    let mut count = 0;
    while let Some(i) = tip {
        count += 1;
        critical[i] = true;
        tip = operations[i].predecessor;
    }
    let busy = occupancy(operations);
    (
        json!({
            "diskBusyMs":busy.disk, "networkBusyMs":busy.network, "ioOverlapMs":busy.overlap,
            "queueMs":queue, "serviceMs":service, "criticalMs":longest, "criticalOperations":count,
            "cancelled":cancelled, "hostPollMs":poll, "apiIpcMs":ipc
        }),
        critical,
    )
}

// Round endpoints once. Independent rounding of start and duration can
// turn two touching slices into an overlap in the trace processor.
fn us(ms: f64) -> u64 {
    (ms * 1000.).round() as u64
}
fn pid(kind: Kind) -> u8 {
    if kind.host() { 2 } else { 1 }
}

pub fn export(mut out: impl Write, trace: &Trace) -> io::Result<Value> {
    let (summary, critical) = summarize(&trace.operations);
    out.write_all(br#"{"traceEvents":["#)?;
    let mut first = true;
    let mut emit = |event: Value| -> io::Result<()> {
        if !first {
            out.write_all(b",\n")?;
        }
        first = false;
        serde_json::to_writer(&mut out, &event)?;
        Ok(())
    };
    for (pid, name) in [(1, "Virtual time"), (2, "Host elapsed time")] {
        emit(json!({"ph":"M","name":"process_name","pid":pid,"tid":0,"args":{"name":name}}))?;
    }
    let mut lanes: BTreeMap<Kind, Vec<(f64, usize)>> = BTreeMap::new();
    let mut tracks = Vec::with_capacity(trace.operations.len());
    let mut changes: BTreeMap<Kind, Vec<(f64, i64)>> = BTreeMap::new();
    let mut next_track = 1;
    for (index, op) in trace.operations.iter().enumerate() {
        let kind = op.kind;
        let pid = pid(kind);
        let slots = lanes.entry(kind).or_default();
        // Trace Event slices on one thread must be disjoint or properly
        // nested. Allocate a lane per overlapping operation, then reuse it.
        let tid = if let Some(slot) = slots.iter_mut().find(|s| s.0 <= op.queued) {
            slot.0 = op.finished;
            slot.1
        } else {
            let tid = next_track;
            next_track += 1;
            slots.push((op.finished, tid));
            emit(json!({"ph":"M","name":"thread_name","pid":pid,"tid":tid,"args":{"name":kind}}))?;
            tid
        };
        tracks.push(tid);
        let id = index + 1;
        let start = op.started.unwrap_or(op.finished);
        let status = if op.completed {
            "completed"
        } else {
            "cancelled"
        };
        let mut slice = |name: Value, from, to, state| {
            emit(
                json!({"ph":"X","name":name,"cat":op.phase,"pid":pid,"tid":tid,
                "ts":us(from),"dur":us(to)-us(from),
                "args":{"operation":id,"state":state,"bytes":op.bytes,"kind":kind,"critical":critical[index],
                        "predecessor":op.predecessor.map_or(0, |p| p+1)}}),
            )
        };
        slice(json!("queued"), op.queued, start, "queued")?;
        if op.started.is_some() {
            slice(json!(kind), start, op.finished, status)?;
            if op.finished > start {
                let events = changes.entry(kind).or_default();
                events.push((start, 1));
                events.push((op.finished, -1));
            }
        } else {
            slice(json!(kind), op.finished, op.finished, status)?;
        }
        if let Some(parent) = op.predecessor {
            let source = &trace.operations[parent];
            // Anchor each end inside its slice so touching boundaries do
            // not accidentally attach a flow to a sibling on the same lane.
            let prior_start = source.started.unwrap_or(source.queued);
            let a = (prior_start + source.finished) * 0.5;
            let b = (op.queued + start.max(op.queued)) * 0.5;
            let b = if b > op.queued {
                b
            } else {
                (start + op.finished) * 0.5
            };
            if us(a) < us(source.finished) && us(b) > us(op.queued) && us(b) < us(op.finished) {
                emit(
                    json!({"ph":"s","cat":"dispatch","name":"ready","id":id,"pid":pid,
                    "tid":tracks[parent],"ts":us(a)}),
                )?;
                emit(
                    json!({"ph":"f","cat":"dispatch","name":"ready","id":id,"pid":pid,
                    "tid":tid,"ts":us(b),"bp":"e"}),
                )?;
            }
        }
    }
    for (kind, mut edges) in changes {
        edges.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
        let mut active = 0;
        for (time, delta) in edges {
            active += delta;
            emit(
                json!({"ph":"C","pid":pid(kind),"tid":0,"ts":us(time),"name":kind,
                "args":{"active":active}}),
            )?;
        }
    }
    for m in &trace.memory {
        emit(
            json!({"ph":"C","pid":1,"tid":0,"cat":m.phase,"ts":us(m.time),"name":"budget",
            "args":{"reservedBytes":m.reserved,"retainedBytes":m.retained,
                    "cachedBytes":m.cached,"pending":m.pending}}),
        )?;
    }
    out.write_all(b"]}\n")?;
    out.flush()?;
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn critical_path_excludes_parallel_siblings_setup_and_host_time() {
        let service = |kind, phase, queued, started, finished, predecessor| Operation {
            kind,
            phase,
            queued,
            started: Some(started),
            finished,
            predecessor,
            completed: true,
            bytes: 0,
        };
        let (summary, critical) = summarize(&[
            service(Kind::Read, Phase::Setup, 0., 0., 20., None),
            service(Kind::Read, Phase::Measurement, 20., 20., 25., None),
            service(Kind::Read, Phase::Measurement, 20., 20., 24., None),
            service(Kind::Upload, Phase::Measurement, 25., 27., 31., Some(1)),
            service(Kind::CpuPoll, Phase::Measurement, 1., 1., 51., None),
        ]);
        assert_eq!(summary["diskBusyMs"], 5.);
        assert_eq!(summary["networkBusyMs"], 4.);
        assert_eq!(summary["ioOverlapMs"], 0.);
        assert_eq!(summary["queueMs"], 2.);
        assert_eq!(summary["serviceMs"], 13.);
        assert_eq!(summary["criticalMs"], 11.);
        assert_eq!(summary["criticalOperations"], 2);
        assert_eq!(summary["hostPollMs"], 50.);
        assert_eq!(critical, [false, true, false, true, false]);
        let mut cancelled = service(Kind::Write, Phase::Measurement, 0., 3., 6., None);
        cancelled.completed = false;
        let busy = occupancy(&[
            cancelled,
            service(Kind::Download, Phase::Measurement, 1., 1., 5., None),
            service(Kind::Upload, Phase::Measurement, 2., 2., 4., None),
            service(Kind::Control, Phase::Measurement, 6., 6., 7., None),
            service(Kind::Server, Phase::Measurement, 1., 1., 9., None),
            service(Kind::Read, Phase::Verification, 1., 1., 8., None),
        ]);
        assert_eq!(busy.disk, 3.);
        assert_eq!(busy.network, 5.);
        assert_eq!(busy.overlap, 2.);
    }
}

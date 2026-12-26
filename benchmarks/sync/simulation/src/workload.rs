mod recovery;
pub mod replay;
use recovery::{Checkpoint, Injection};
use replay::Step;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, future::poll_fn, task::Poll, time::Instant};
use sync_runtime::local::events::Change;
use sync_simulation_host::{
    BodyTraffic, Config as HostConfig, Device, RemoteKind, Request, Result, Simulation, admission,
    digest,
};

use sync_simulation_host::scenario::{
    Action, Entry, Expected, InitialEdit, Setup, Trigger, Workload,
};

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
struct Config {
    workload: Workload,
    #[serde(default)]
    remote: RemoteKind,
    #[serde(default)]
    fault: Option<Injection>,
    #[serde(flatten)]
    host: HostConfig,
}

#[derive(Deserialize)]
pub struct Input {
    config: Config,
    entries: Vec<Entry>,
}

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.
}

fn percentile<T: Copy + PartialOrd>(values: &[T], pct: usize) -> Option<T> {
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    sorted
        .get((sorted.len() * pct).div_ceil(100).checked_sub(1)?)
        .copied()
}

fn populate(device: &Device, entries: &[Entry]) {
    for entry in entries {
        device.vault.put(&entry.path, entry.bytes(false));
    }
}

fn seed(device: &Device, entries: &[Entry]) -> Result<()> {
    populate(device, entries);
    device.clock.run(async {
        device.scan().await?;
        device.transfer(Request::Push).await
    })
}

fn verify(device: &Device, expected: &BTreeMap<String, String>, scan_only: bool) -> Result<()> {
    let files = device.vault.files.borrow();
    if files.len() != expected.len()
        || files
            .iter()
            .any(|(p, file)| expected.get(p) != Some(&digest(&file.bytes)))
    {
        return Err("Vault path or content mismatch".into());
    }
    if scan_only {
        device.store.verify_scan(expected)
    } else {
        device.verify_synced(expected)
    }
}

fn prepare_baseline(input: &Input, simulation: &Simulation, device: &Device) -> Result<()> {
    let Input { config, entries } = input;
    let install = config.workload.recipe().setup != Setup::Seed;
    if simulation.remote_kind() == RemoteKind::Memory
        && entries.iter().all(|entry| entry.path.ends_with(".md"))
    {
        device.clock.run(async {
            for entry in entries {
                device
                    .seed_note(&entry.path, entry.bytes(false), install)
                    .await?;
            }
            if install {
                device.checkpoint().await?;
            }
            Ok(())
        })
    } else if install {
        // A clean incremental baseline needs cached local size and
        // mtime. Reconcile once after setup, before any user edit.
        seed(device, entries)?;
        let scan = device.clock.run(device.scan())?;
        if scan.files_scanned != entries.len()
            || scan.files_queued_for_upsert != 0
            || scan.files_queued_for_delete != 0
        {
            return Err("Dirty baseline after fixture upload".into());
        }
        Ok(())
    } else {
        seed(&simulation.join()?, entries)
    }
}

fn prepare(input: &Input, simulation: &Simulation) -> Result<(Device, Option<Device>)> {
    let Input { config, entries } = input;
    let device = simulation.join()?;
    let mut verifier = None;
    let recipe = config.workload.recipe();
    match recipe.setup {
        Setup::Populate => populate(&device, entries),
        Setup::Queue => {
            let count = entries.len() - recipe.saves;
            populate(&device, &entries[..count]);
            device.clock.run(device.scan())?;
        }
        _ => {
            prepare_baseline(input, simulation, &device)?;
            if recipe.setup == Setup::RemoteEdit {
                let writer = simulation.replica(&device)?;
                let entry = &entries[0];
                writer.vault.put(&entry.path, entry.bytes(true));
                writer.clock.run(async {
                    writer.observe(&entry.path, Change::Modify).await?;
                    writer.transfer(Request::Push).await
                })?;
            } else if config.workload.uploads() {
                verifier = Some(simulation.replica(&device)?);
            }
        }
    }
    // The external write/rename precedes the observed sync event. Keep it
    // outside the timer on both backends, including offline batch edits.
    let changed = config.workload.changes(entries.len());
    match recipe.setup {
        Setup::LocalEdit => {
            for entry in &entries[..changed] {
                device.vault.put(&entry.path, entry.bytes(true));
            }
        }
        Setup::Move => {
            let mut files = device.vault.files.borrow_mut();
            for entry in &entries[..changed] {
                let file = files.remove(&entry.path).ok_or("Missing source")?;
                if files.insert(entry.moved(), file).is_some() {
                    return Err("Occupied move destination".into());
                }
            }
        }
        _ => {}
    }
    Ok((simulation.restart(&device)?, verifier))
}

async fn save(device: &Device, entry: &Entry) -> Result<()> {
    device.vault.put(&entry.path, entry.bytes(false));
    device
        .stats()
        .borrow_mut()
        .edits
        .insert(entry.path.clone(), device.clock.elapsed());
    device.observe(&entry.path, Change::Create).await
}

async fn attachment_save(device: &Device, note: &Entry) -> Result<()> {
    let mut push = Box::pin(device.transfer(Request::Push));
    // Observe the first binary PUT while it is outstanding. Do not rely on
    // a timer or the file completion callback, both can miss the transfer.
    poll_fn(|cx| {
        if let Poll::Ready(result) = push.as_mut().poll(cx) {
            return Poll::Ready(result.and(Err("Upload finished before foreground save".into())));
        }
        let stats = device.stats().borrow();
        if stats.upload_requests == 0 {
            Poll::Pending
        } else if stats.upload_requests == 1 && stats.uploaded_bytes == 0 {
            Poll::Ready(Ok(()))
        } else {
            Poll::Ready(Err("Missed first attachment PUT".into()))
        }
    })
    .await?;
    futures_util::future::try_join(save(device, note), push).await?;
    finish_saves(device).await
}

async fn priority(device: &Device, entries: &[Entry], count: usize) -> Result<()> {
    let background = entries.len() - count;
    let saves = async {
        for (i, entry) in entries[background..].iter().enumerate() {
            let target = (i + 1) * background / (count + 1);
            poll_fn(|cx| {
                let mut stats = device.stats().borrow_mut();
                if stats.completed.len() - stats.latencies.len() >= target {
                    Poll::Ready(())
                } else {
                    stats.waiter = Some(cx.waker().clone());
                    Poll::Pending
                }
            })
            .await;
            save(device, entry).await?;
        }
        Ok::<_, sync_simulation_host::Error>(())
    };
    futures_util::future::try_join(device.transfer(Request::Push), saves).await?;
    finish_saves(device).await
}

// A watcher can queue a save after the running window's last probe,
// especially if an exclusive snapshot delayed its admission. Deliver
// that turn once inside the measurement, never during verification.
async fn finish_saves(device: &Device) -> Result<()> {
    if !device.stats().borrow().edits.is_empty() {
        device.transfer(Request::Push).await?;
    }
    Ok(())
}

async fn interrupt(device: &Device, target: usize) -> Result<()> {
    // A stop can drop callbacks for files already written by a batch.
    // Count successful creates across both sessions.
    device.stats().borrow_mut().track_creates = true;
    let mut pull = Box::pin(device.transfer(Request::Pull));
    poll_fn(|cx| {
        if let Poll::Ready(result) = pull.as_mut().poll(cx) {
            return Poll::Ready(result.and(Err("Pull finished before interruption".into())));
        }
        let installed = device.stats().borrow().completed.len();
        if installed >= target {
            device.stats().borrow_mut().interrupted_at = Some(installed);
            return Poll::Ready(Ok(()));
        }
        Poll::Pending
    })
    .await
}

async fn measure(
    device: &Device,
    workload: Workload,
    entries: &[Entry],
    actions: &[Action],
) -> Result<()> {
    let changed = workload.changes(entries.len());
    let recipe = workload.recipe();
    for action in actions {
        match action {
            Action::Scan => {
                let scan = device.scan().await?;
                device.stats().borrow_mut().files_scanned = Some(scan.files_scanned);
                if scan.files_scanned != entries.len()
                    || scan.files_queued_for_upsert != changed
                    || scan.files_queued_for_delete != 0
                {
                    return Err("Unexpected scan result".into());
                }
            }
            Action::Pull => device.transfer(Request::Pull).await?,
            Action::Push => device.transfer(Request::Push).await?,
            Action::PriorityPush if recipe.trigger == Some(Trigger::FirstUpload) => {
                attachment_save(device, &entries[1]).await?
            }
            Action::PriorityPush if recipe.trigger == Some(Trigger::Spread) => {
                priority(device, entries, recipe.saves).await?
            }
            Action::Observe => {
                for entry in &entries[..changed] {
                    device.observe(&entry.path, Change::Modify).await?;
                }
            }
            Action::Rename => {
                for entry in &entries[..changed] {
                    device
                        .observe(
                            &entry.moved(),
                            Change::Rename {
                                old_path: entry.path.clone(),
                                from_included: true,
                                has_file: true,
                            },
                        )
                        .await?;
                }
            }
            Action::Interrupt if recipe.trigger == Some(Trigger::OneThird) => {
                interrupt(device, entries.len() / 3).await?
            }
            _ => return Err("Unsupported single-client action".into()),
        }
    }
    Ok(())
}

fn report(
    device: &Device,
    work: Workload,
    total: f64,
    admission: admission::Ledgers,
    injected: bool,
) -> Result<Value> {
    let counters = device.stats().borrow();
    let mut metrics = serde_json::to_value(&*counters).unwrap();
    let limit = device.budget.resource_limits().unwrap().bytes;
    if work == Workload::Reopen
        && (counters.read_calls != 0
            || counters.http_requests != 0
            || counters.page_requests != 0
            || !counters.commits.is_empty()
            || counters.write_calls != 0)
    {
        return Err("Clean reopen performed unexpected work".into());
    }
    if work == Workload::Move && counters.uploaded_bytes != 0 {
        return Err("Move retransmitted content".into());
    }
    if work.recipe().saves != 0 && counters.latencies.len() != work.recipe().saves {
        return Err("Missing foreground completion".into());
    }
    if !injected
        && matches!(work, Workload::SinglePush | Workload::SinglePull)
        && counters.transfers != [1]
    {
        return Err("Single edit transferred unrelated content".into());
    }
    let samples = counters.completed.values().copied().collect::<Vec<_>>();
    let attachment = counters
        .completed
        .iter()
        .filter(|(path, _)| !path.ends_with(".md"))
        .map(|(_, time)| *time)
        .min_by(f64::total_cmp);
    let extra = json!({
        "firstAttachmentAppliedMs": attachment,
        "notesBeforeFirstAttachment": attachment.map(|end| counters.notes.iter().filter(|t| **t < end).count()),
        "totalMs": total, "virtualMs": device.clock.elapsed(), "filesApplied": samples.len(),
        "firstNoteAppliedMs": counters.notes.first(), "noteAppliedP95Ms": percentile(&counters.notes,95),
        "fileAppliedP95Ms": percentile(&samples,95), "priorityEdits": counters.latencies.len(),
        "priorityEditP95Ms": percentile(&counters.latencies,95), "transferItemsP50": percentile(&counters.transfers,50),
        "transferItemsP95": percentile(&counters.transfers,95), "commitRequests": counters.commits.len(),
        "commitItemsP95": percentile(&counters.commits,95), "budgetBytes":limit,
    });
    metrics
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    let resource = admission.report();
    metrics
        .as_object_mut()
        .unwrap()
        .extend(resource.as_object().unwrap().clone());
    Ok(metrics)
}

#[cfg(test)]
pub fn run(input: Input) -> Result<Value> {
    run_instrumented(input, false).map(|(sample, _)| sample)
}

type Output = (Value, Option<sync_simulation_host::trace::Trace>);

pub fn run_instrumented(input: Input, trace: bool) -> Result<Output> {
    execute(input, trace, &mut Vec::new())
}

fn execute(mut input: Input, trace: bool, steps: &mut Vec<Step>) -> Result<Output> {
    // The manifest workload includes synthetic .bin attachments.
    input.config.host.file_rules.include_other_files = true;
    let (mut sample, trace, traffic) = execute_once(&input, trace, steps)?;
    if input.config.fault.take().is_some() {
        // Use a fresh key and isolated clients for the control run. The first
        // vault is already verified and dropped. No extra drain can repair it.
        steps.push(Step::Control);
        let reference = Instant::now();
        let (_, _, control) = execute_once(&input, false, &mut Vec::new())?;
        recovery::add_traffic(&mut sample["metrics"], traffic, control);
        sample["verificationMs"] =
            json!(sample["verificationMs"].as_f64().unwrap() + ms(reference));
    }
    Ok((sample, trace))
}

fn run_actions(
    input: &Input,
    simulation: &Simulation,
    device: &mut Device,
) -> Result<admission::Ledgers> {
    let workload = input.config.workload;
    let actions = &workload.recipe().measure;
    let split = actions
        .iter()
        .position(|a| *a == Action::Restart)
        .unwrap_or(actions.len());
    device
        .clock
        .run(measure(device, workload, &input.entries, &actions[..split]))?;
    let mut counters = admission::checked(device)?;
    if split < actions.len() {
        *device = simulation.restart(device)?;
        device.budget.enable_metrics();
        device.stats().borrow_mut().resumed_at = Some(device.clock.elapsed());
        device.clock.run(measure(
            device,
            workload,
            &input.entries,
            &actions[split + 1..],
        ))?;
        counters.append(admission::checked(device)?);
    }
    Ok(counters)
}

fn execute_once(
    input: &Input,
    trace: bool,
    steps: &mut Vec<Step>,
) -> Result<(
    Value,
    Option<sync_simulation_host::trace::Trace>,
    BodyTraffic,
)> {
    let start = Instant::now();
    let Input { config, entries } = input;
    let workload = config.workload;
    let changed = workload.changes(entries.len());
    workload.validate(entries)?;
    if let Some(fault) = config.fault {
        fault.validate(workload, config.remote)?;
        steps.push(Step::Setup(workload.recipe().setup));
    }
    let simulation = Simulation::new(config.host.clone(), config.remote)?;
    if trace {
        simulation.enable_trace();
    }
    let (mut device, verifier, foreground) = if workload == Workload::InitialEdit {
        let source = simulation.join()?;
        let edit = InitialEdit::seed(&source, entries)?;
        (simulation.join()?, None, Some(edit))
    } else {
        let (device, verifier) = prepare(input, &simulation)?;
        (device, verifier, None)
    };
    let peer = (workload == Workload::SharedPull)
        .then(|| simulation.join_shared(&device))
        .transpose()?;
    let checkpoint = config
        .fault
        .map(|_| Checkpoint::new(input, &simulation, &device))
        .transpose()?;
    device.stats().take();
    device.clock.start();
    device.budget.enable_metrics();
    let preparation = ms(start);
    let started = Instant::now();
    let mut edited = None;
    let mut fired = None;
    let mut pull_times = None;
    let admission = if let Some(fault) = config.fault {
        let (at, counters) = fault.run(input, &simulation, &mut device, steps)?;
        fired = Some(at);
        counters
    } else if let Some(other) = &peer {
        let pull = async |client: &Device| -> Result<f64> {
            measure(client, workload, entries, &workload.recipe().measure).await?;
            Ok(client.clock.elapsed())
        };
        pull_times = Some(
            device
                .clock
                .run(futures_util::future::try_join(pull(&device), pull(other)))?,
        );
        admission::checked(&device)?
    } else if let Some(edit) = &foreground {
        edited = Some(device.clock.run(edit.measure(&device, entries))?);
        admission::checked(&device)?
    } else {
        run_actions(input, &simulation, &mut device)?
    };
    let total = ms(started);
    let memory = device.clock.memory_stats();
    let traffic = device.clock.body_traffic();
    if fired.is_some() {
        steps.push(Step::Verify);
    }
    simulation.begin_verification();
    let verification = Instant::now();
    let mut metrics = report(&device, workload, total, admission, config.fault.is_some())?;
    if let (Some(checkpoint), Some(at)) = (checkpoint, fired) {
        checkpoint.verify(&simulation, &device, at, &mut metrics)?;
    }
    if config.remote == RemoteKind::Api {
        metrics["apiIpcMs"] = json!(device.clock.api_ms());
    }
    if let Some(server) = device.clock.server_stats() {
        metrics.as_object_mut().unwrap().extend(
            serde_json::to_value(server)
                .unwrap()
                .as_object()
                .unwrap()
                .clone(),
        );
    }
    if let Some(stats) = memory {
        if config
            .host
            .environment
            .memory
            .is_some_and(|m| m.fail_at.is_some())
            && stats.model_allocation_failures == 0
        {
            return Err("Missed configured allocation failure".into());
        }
        metrics.as_object_mut().unwrap().extend(
            serde_json::to_value(stats)
                .unwrap()
                .as_object()
                .unwrap()
                .clone(),
        );
    }
    if !matches!(workload, Workload::InitialScan | Workload::Reopen)
        && metrics["filesApplied"] != changed
    {
        return Err(format!(
            "Expected {changed} file completions, got {}",
            metrics["filesApplied"]
        )
        .into());
    }
    if let (Some(scenario), Some(target)) = (foreground, edited) {
        scenario.verify(&device, entries, target)?;
    } else {
        let expected = workload.expected(entries, None)?;
        verify(
            &device,
            &expected,
            workload.recipe().expect == Expected::Pending,
        )?;
        if let Some(peer) = peer {
            verify(&peer, &expected, false)?;
            let count = peer.stats().borrow().completed.len();
            if count != changed {
                return Err("Missing shared peer completions".into());
            }
            let (primary, secondary) = pull_times.ok_or("Missing shared pull timing")?;
            metrics["primaryPullMs"] = json!(primary);
            metrics["peerPullMs"] = json!(secondary);
            metrics["peerFilesApplied"] = json!(count);
        }
        if workload.uploads() {
            let reader = match verifier {
                Some(reader) => reader,
                None => simulation.join()?,
            };
            reader.clock.run(reader.transfer(Request::Pull))?;
            verify(&reader, &expected, false)?;
        }
    }
    Ok((
        json!({
            "remote":simulation.remote_kind(), "preparationMs":preparation, "verificationMs":ms(verification), "metrics":metrics,
            "changedBytes":entries[..changed].iter().map(|e|e.size).sum::<usize>(),
        }),
        simulation.take_trace(),
        traffic,
    ))
}

#[cfg(test)]
mod tests;

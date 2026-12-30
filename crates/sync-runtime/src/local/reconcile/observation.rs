//! Listing and hashing are I/O. Preserve the order of the original
//! snapshot regardless of the order in which hash workers finish.
use super::*;
use futures_util::{StreamExt, stream::FuturesUnordered};
use sync_core::planner::push::Read;
use sync_trace::{
    Scope,
    evidence::{Local, ReadResult, Subject},
};

pub(super) async fn list<S: Scan>(
    io: &S,
    rules: &impl ScanRules<S::Error>,
    exclusions: &mut selection::Exclusions,
    check: &impl Fn() -> Result<(), S::Error>,
) -> Result<owners::Files, S::Error> {
    let mut files = owners::Files::default();
    // Configuration files override ordinary listings at the same exact path.
    for source in [FileSource::Vault, FileSource::Config] {
        let total = io.file_count(source)?;
        let mut offset = 0;
        while offset < total {
            let count = BATCH.min(total - offset);
            let batch = io.files(source, offset, count).await?;
            check()?;
            if batch.len() != count {
                return Err(io.stale());
            }
            offset += batch.len();
            for file in batch {
                // A config source may have listed files before a category
                // was disabled. The live policy owns the final decision.
                if source == FileSource::Vault || rules.included(&file.path)? {
                    files.insert(file);
                } else {
                    exclusions
                        .trace
                        .local(Subject::path(&file.path), Local::Rule { included: false });
                }
            }
        }
    }
    files.exclude(io, rules, exclusions).await?;
    check()?;

    Ok(files)
}

pub(super) struct Observed {
    pub(super) requested: Vec<Listed>,
    pub(super) hashes: Vec<String>,
    pub(super) summary: Summary,
    pub(super) possible_rename: bool,
}

pub(super) async fn observe<S: Scan>(
    io: &S,
    files: owners::Files,
    entries: &[Entry],
    owners: &owners::Owners,
    concurrency: usize,
    check: &impl Fn() -> Result<(), S::Error>,
    trace: &Scope,
) -> Result<Observed, S::Error> {
    let mut summary = Summary::default();
    let mut requested = vec![];
    let mut possible_rename = false;
    for file in files.ordered() {
        if summary.files_scanned != 0 && summary.files_scanned % BATCH == 0 {
            io.yield_if_needed().await?;
            check()?;
        }
        summary.files_scanned += 1;
        let (source, existing) = owners.source(entries, &file.path);
        let cached = || {
            existing
                .and_then(|r| r.cached_hash(&file.path, file.stat))
                .is_some()
                && !io.recheck_snapshot(&file.path)
        };
        let subject = Subject {
            file: existing.map(|row| row.entry_id.as_str()),
            ..Subject::path(&file.path)
        };
        match crate::local::evidence::read(trace, subject, source, cached, || io.can_hash(&file)) {
            Read::Cached => {}
            Read::Hash => requested.push(file),
            Read::Defer { possible_move } => possible_rename |= possible_move,
        }
    }
    #[cfg(feature = "test-support")]
    io.phase("hashingMs")?;
    let hashes = hashes(io, &requested, concurrency, check, trace).await?;
    check()?;
    // Keep unstable names in the listing, but out of every hash-based
    // match. Like an unreadable new file, one may hide an offline rename.
    let mut results = hashes.iter();
    requested.retain(|file| {
        if results.next().unwrap().is_some() {
            return true;
        }
        summary.deferred_reads = true;
        possible_rename |= owners.source(entries, &file.path).0.could_hide_move();
        false
    });
    let hashes: Vec<_> = hashes.into_iter().flatten().collect();

    Ok(Observed {
        requested,
        hashes,
        summary,
        possible_rename,
    })
}

async fn hashes<S: Scan>(
    io: &S,
    files: &[Listed],
    limit: usize,
    check: &impl Fn() -> Result<(), S::Error>,
    trace: &Scope,
) -> Result<Vec<Option<String>>, S::Error> {
    let budget = &io.budget();
    let mut results = vec![None; files.len()];
    let mut next = files.iter().enumerate();
    let mut active = FuturesUnordered::new();
    let mut failure = None;
    loop {
        // Keep the host cap for the whole scan. A policy decrease only
        // delays refills, so outstanding reads keep their snapshot.
        let width = io.hash_concurrency(limit).clamp(1, limit.max(1));
        while failure.is_none() && active.len() < width {
            let Some((index, file)) = next.next() else {
                break;
            };
            active.push(async move {
                let result = match check() {
                    Ok(()) => io.hash(budget, file).await,
                    Err(error) => Err(error),
                };
                (index, result)
            });
        }
        let Some((index, result)) = active.next().await else {
            break;
        };
        // A failed read must not release the snapshot while sibling reads still run.
        match result {
            Ok(hash) => {
                trace.local(
                    Subject::path(&files[index].path),
                    Local::Hash {
                        result: ReadResult::Verified,
                    },
                );
                results[index] = Some(hash);
            }
            Err(e) if io.defer_hash(&e) => {
                trace.local(
                    Subject::path(&files[index].path),
                    Local::Hash {
                        result: ReadResult::Deferred,
                    },
                );
            }
            Err(e) => {
                trace.local(
                    Subject::path(&files[index].path),
                    Local::Hash {
                        result: ReadResult::Failed,
                    },
                );
                failure.get_or_insert(e);
            }
        }
    }
    failure.map_or(Ok(results), Err)
}

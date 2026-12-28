//! The source is already synced. Modify the first installed note on another
//! device while its initial pull is still in flight. Publish exactly once.
use super::{Action, Entry, Trigger, Workload};
use crate::{Device, Request, Result, digest};
use std::{collections::BTreeMap, future::poll_fn, task::Poll};
use sync_runtime::local::events::Change;

pub struct InitialEdit {
    source: Device,
    identities: BTreeMap<String, String>,
    cursor: u64,
}

impl InitialEdit {
    pub fn seed(source: &Device, entries: &[Entry]) -> Result<Self> {
        Workload::InitialEdit.validate(entries)?;
        if !source.vault.files.borrow().is_empty() || source.store.cursor_value() != 0 {
            return Err("Initial edit needs an empty source".into());
        }
        for entry in entries {
            source.vault.put(&entry.path, entry.bytes(false));
        }
        source.clock.run(async {
            source.scan().await?;
            source.transfer(Request::Push).await
        })?;
        source.verify_synced(&Workload::InitialPull.expected(entries, None)?)?;
        Ok(Self {
            source: source.clone(),
            identities: source.store.identities(),
            cursor: source.store.cursor_value(),
        })
    }

    pub async fn measure(&self, client: &Device, entries: &[Entry]) -> Result<usize> {
        let recipe = Workload::InitialEdit.recipe();
        if recipe.trigger != Some(Trigger::FirstNote)
            || recipe.measure != [Action::PullWithEdit, Action::Push]
        {
            return Err("Unsupported foreground schedule".into());
        }
        let mut pull = Box::pin(client.transfer(Request::Pull));
        let (path, installed) = poll_fn(|cx| {
            if let Poll::Ready(result) = pull.as_mut().poll(cx) {
                return Poll::Ready(result.and(Err("Initial pull missed the edit trigger".into())));
            }
            let stats = client.stats().borrow();
            match stats.first_note.as_ref() {
                Some(path) => Poll::Ready(Ok((path.clone(), stats.completed.len()))),
                None => Poll::Pending,
            }
        })
        .await?;
        if installed >= entries.len() {
            return Err("Foreground edit happened after the initial pull".into());
        }
        let target = entries
            .iter()
            .position(|e| e.path == path)
            .ok_or("Unknown installed note")?;
        if client.vault.file(&path)?.bytes.as_slice() != entries[target].bytes(false) {
            return Err("Incorrect initial note".into());
        }
        client.stats().borrow_mut().foreground_at = Some(installed);
        client.vault.put(&path, entries[target].bytes(true));
        let edit = client.observe(&path, Change::Modify);
        futures_util::future::try_join(pull, edit).await?;
        client.transfer(Request::Push).await?;
        Ok(target)
    }

    /// The only receiver pull is the observer action, outside measurement.
    /// Never repair or sync the measured client during verification.
    pub fn verify(&self, client: &Device, entries: &[Entry], target: usize) -> Result<()> {
        let expected = Workload::InitialEdit.expected(entries, Some(target))?;
        self.check(client, &expected)?;
        self.source.clock.run(self.source.transfer(Request::Pull))?;
        self.check(&self.source, &expected)
    }

    fn check(&self, peer: &Device, expected: &BTreeMap<String, String>) -> Result<()> {
        if peer.store.cursor_value() != self.cursor + 1 {
            return Err("Foreground edit did not advance exactly one revision".into());
        }
        let files = peer.vault.files.borrow();
        if files.len() != expected.len()
            || files
                .iter()
                .any(|(path, file)| expected.get(path) != Some(&digest(&file.bytes)))
        {
            return Err("Foreground edit diverged".into());
        }
        peer.verify_synced(expected)?;
        if peer.store.identities() != self.identities {
            return Err("Foreground edit replaced a file identity".into());
        }
        Ok(())
    }
}

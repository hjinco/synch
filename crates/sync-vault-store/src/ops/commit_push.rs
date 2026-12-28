//! Conditional push acknowledgements. Only a fully matching batch can claim
//! paths, release displaced owners or publish selected ciphertext.
use super::{Draft, Invalid, Lookup, Reads, Record, cancellations};
use crate::rows::{StateInput, StateRow, same_snapshot};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use sync_content::v3::Id;

#[derive(Clone, Copy, Debug)]
enum Retirement {
    Draft,
    Sending(Id),
}

#[derive(Clone, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PushWrite {
    #[serde(skip)]
    queue_block: bool,
    #[serde(skip)]
    upload_attempt: Option<Value>,
    #[serde(skip)]
    merge_output: Option<Value>,
    #[serde(skip)]
    chained_move: Option<Box<Value>>,
    #[serde(skip)]
    displacement: Option<Box<Value>>,
    #[serde(skip)]
    retire: Option<Retirement>,
    /// The snapshot the write was prepared from, or `null` for a new entry.
    #[serde(deserialize_with = "Expected::from_host")]
    expected: Expected,
    pub next: StateInput,
    /// The host holds the bytes. The plan only selects which ones to write.
    pub blob: bool,
}

/// Host callers provide an exact JSON snapshot (including field presence). Rust
/// callers retain the typed projection of the same fields through the write.
#[derive(Clone, Debug)]
enum Expected {
    Observed(Option<Box<StateRow>>),
    Host(Value),
}

impl Expected {
    fn from_host<'de, D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        Value::deserialize(de).map(Self::Host)
    }

    fn matches(&self, record: Option<&Record>) -> bool {
        match self {
            Self::Host(value) => {
                !record.is_some_and(Record::has_chained_move) && same_snapshot(record, value)
            }
            Self::Observed(state) => record.map(Record::state).as_ref() == state.as_deref(),
        }
    }

    fn held_path(&self) -> Option<&str> {
        match self {
            Self::Observed(state) => state
                .as_ref()?
                .remote
                .as_ref()
                .filter(|r| !r.deleted)?
                .path
                .as_deref(),
            Self::Host(value) => {
                let remote = &value["remote"];
                (remote["deleted"] == false)
                    .then(|| remote["path"].as_str())
                    .flatten()
            }
        }
    }
}

impl PushWrite {
    pub fn observed(expected: Option<StateRow>, next: StateInput, blob: bool) -> Self {
        Self {
            queue_block: false,
            upload_attempt: None,
            merge_output: None,
            chained_move: None,
            displacement: None,
            retire: None,
            expected: Expected::Observed(expected.map(Box::new)),
            next,
            blob,
        }
    }

    /// Publish only as part of the complete cycle. The marker makes an
    /// interrupted exchange distinguishable from a queued local rename.
    pub fn prepare_chained_move(
        expected: StateRow,
        head: crate::RemoteRow,
        vault: Id,
    ) -> Option<(Self, StateRow)> {
        let previous = expected.remote.as_ref()?;
        if expected.has_chained_move()
            || head.entry_id != expected.entry_id
            || previous.deleted
            || previous.v3.is_none()
            || previous.revision <= expected.base.revision
            || previous.revision >= head.revision
            || previous.path.as_deref()? != expected.local.as_ref()?.live_path()?
        {
            return None;
        }
        let mut next = expected.clone();
        next.remote = Some(head);
        let marker = Box::new(next.chained_move_binding(vault)?);
        let mut write = Self::observed(Some(expected), next.clone().into(), false);
        next.chained_move = Some(marker.clone());
        write.chained_move = Some(marker);
        Some((write, next))
    }

    /// Preserve the original edit and the new remote path across the
    /// conditional write. The next CAS also compares the output marker.
    pub fn prepare_merge(
        expected: StateRow,
        hash: &str,
        length: u64,
        different_prefix: bool,
    ) -> Option<(Self, StateRow)> {
        let marker = expected.merge_binding(hash, length, different_prefix)?;
        let mut write =
            Self::observed(Some(expected.clone()), expected.clone().into(), false).queue_block();
        write.merge_output = Some(marker.clone());
        let mut journal = expected;
        journal.dirty.as_mut()?.merge_output = Some(marker);
        Some((write, journal))
    }

    /// Freeze the pending move before the adapter may hide its source.
    pub fn prepare_displacement(
        expected: StateRow,
        vault: Id,
        owner: Id,
        slot: u32,
    ) -> Option<(Self, StateRow)> {
        // The first reservation may skip occupied names. Once a capture
        // can exist, redirect only from the matching journal to its next slot.
        if expected.dirty.as_ref()?.displacing()
            && expected.displacement(vault, owner)?.checked_add(1)? != slot
        {
            return None;
        }
        let marker = Box::new(expected.displacement_binding(vault, owner, slot)?);
        let mut write =
            Self::observed(Some(expected.clone()), expected.clone().into(), false).queue_block();
        write.displacement = Some(marker.clone());
        let mut journal = expected;
        journal.dirty.as_mut()?.displacement = Some(marker);
        Some((write, journal))
    }

    /// Retire a local draft only in the transaction that transfers its
    /// path to the authenticated owner. Never release a server-backed row.
    pub fn retire_draft(draft: StateRow) -> Self {
        let mut write = Self::observed(Some(draft.clone()), draft.into(), false);
        write.retire = Some(Retirement::Draft);
        write
    }

    /// The same transaction must keep the transfer ID until the server
    /// confirms that the staged blocks no longer have a reservation.
    pub fn retire_sending(draft: StateRow, vault: Id) -> Self {
        let mut write = Self::retire_draft(draft);
        write.retire = Some(Retirement::Sending(vault));
        write
    }

    pub fn queue_block(mut self) -> Self {
        self.queue_block = true;
        self
    }

    /// Project the queued edit for immediate dispatch after the conditional
    /// write succeeds. The next write still checks this exact snapshot.
    pub fn queued_edit(
        expected: impl Into<Option<StateRow>>,
        next: StateInput,
    ) -> (Self, StateRow) {
        let mut state = Record::from_state(&next).state();
        if let Some(pending) = &mut state.dirty {
            pending.queued_block = true;
        }
        (
            Self::observed(expected.into(), next, false).queue_block(),
            state,
        )
    }

    /// Keep the projection used for the next CAS identical to the entry
    /// written by apply, including the unsent -> dispatched transition.
    pub fn upload(
        expected: Option<StateRow>,
        next: StateInput,
        phase: crate::UploadPhase,
        vault: sync_content::v3::Id,
    ) -> (Self, StateRow) {
        let mut state = Record::from_state(&next).state();
        let mut write = Self::observed(expected, next, false);
        write.queue_block = phase == crate::UploadPhase::Planning;
        state.dirty.as_mut().unwrap().queued_block = write.queue_block;
        write.upload_attempt = Some(
            state
                .upload_binding(vault, phase)
                .expect("complete upload edit"),
        );
        state.dirty.as_mut().unwrap().upload_attempt = write.upload_attempt.clone();
        (write, state)
    }

    // The expected snapshot is checked inside the transaction. An unchanged
    // live path already belongs to this entry and needs no additional lookup.
    fn claimed_path(&self) -> Option<&str> {
        let remote = self.next.remote.as_ref()?;
        let path = remote
            .path
            .as_deref()
            .filter(|p| !remote.deleted && !p.is_empty())?;
        (self.expected.held_path() != Some(path)).then_some(path)
    }
}

pub(super) fn reads(writes: &[PushWrite]) -> Reads {
    Reads::for_entries(
        "commitPush",
        writes.iter().flat_map(|write| {
            let id = Lookup::Id(write.next.entry_id.clone());
            let owner = write
                .claimed_path()
                .map(|path| Lookup::RemotePath(path.to_owned()));
            let cleanup = match write.retire {
                Some(Retirement::Sending(vault)) => Some(Lookup::Id(cancellations::key(vault))),
                _ => None,
            };
            std::iter::once(id).chain(owner).chain(cleanup)
        }),
    )
}

pub(super) fn apply(
    writes: &[PushWrite],
    draft: &mut Draft,
    blobs: &mut Vec<usize>,
) -> Result<bool, Invalid> {
    for (index, write) in writes.iter().enumerate() {
        let current = draft.get(&write.next.entry_id);
        if !write.expected.matches(current) {
            return Ok(false);
        }
        if let Some(retirement) = write.retire {
            let Some(record) = current else {
                return Ok(false);
            };
            if record.base_revision != 0
                || record.remote_known
                || !record.has_pending()
                || !writes.iter().any(|other| {
                    other.retire.is_none()
                        && other
                            .next
                            .local
                            .as_ref()
                            .is_some_and(|row| row.path.is_some() && row.path == record.local_path)
                })
            {
                return Ok(false);
            }
            let state = record.state();
            match retirement {
                Retirement::Draft if !state.sending() && !state.committing() => {}
                Retirement::Sending(vault) if state.sending() && state.matches_upload(vault) => {
                    let transfer = state.upload_id().map_err(|e| Invalid(e.into()))?;
                    cancellations::update(draft, vault, transfer, false)?;
                }
                _ => return Ok(false),
            }
            draft.set(&write.next.entry_id, None);
            continue;
        }
        write.next.validate_v3_entry()?;
        let mut record = Record::from_state(&write.next);
        // A push acknowledges sync state. Other host fields can
        // change independently after the snapshot was read.
        if let Some(current) = current {
            if (current.has_v3() && !record.has_v3())
                || (current.pending_v3.is_some()
                    && record.pending_v3.is_none()
                    && record.remote_v3.is_none())
            {
                return Err(Invalid(
                    "Legacy acknowledgement cannot replace v3 state".into(),
                ));
            }
            record.extra.clone_from(&current.extra);
        }
        // Both native and JS stores preserve extra fields. Bind this marker to
        // one mutation so unrelated writes can never mark a later upload unsent.
        let replaced = record.pending_mutation_id.as_ref()
            != current.and_then(|r| r.pending_mutation_id.as_ref());
        if let Some(marker) = &write.chained_move {
            record
                .extra
                .insert(Record::CHAINED_MOVE.into(), marker.as_ref().clone());
        } else {
            record.extra.remove(Record::CHAINED_MOVE);
        }
        if let Some(marker) = &write.displacement {
            record
                .extra
                .insert(Record::DISPLACEMENT.into(), marker.as_ref().clone());
        } else if replaced || write.queue_block {
            record.extra.remove(Record::DISPLACEMENT);
        }
        if let Some(output) = &write.merge_output {
            record
                .extra
                .insert(Record::MERGE_OUTPUT.into(), output.clone());
        } else if write.queue_block {
            // Requeuing the same verified preimage can abandon a merge
            // without changing the mutation or its conflict path.
            record.extra.remove(Record::MERGE_OUTPUT);
        }
        if let Some(attempt) = &write.upload_attempt {
            record
                .extra
                .insert(Record::UPLOAD_ATTEMPT.into(), attempt.clone());
        } else if replaced || write.queue_block {
            record.extra.remove(Record::UPLOAD_ATTEMPT);
        }
        if write.queue_block {
            let id = record
                .pending_mutation_id
                .as_ref()
                .ok_or_else(|| Invalid("Missing queued block".into()))?;
            record
                .extra
                .insert(Record::QUEUED_BLOCK.into(), Value::String(id.clone()));
        } else if replaced || write.upload_attempt.is_some() {
            record.extra.remove(Record::QUEUED_BLOCK);
        }
        draft.set(&write.next.entry_id, Some(record));
        if write.blob {
            blobs.push(index);
        }
    }
    release_displaced_paths(draft, writes);
    Ok(true)
}

// A rename or restore can be acknowledged before the former owner's
// pending move or delete. Release only its remote index claim. Its base,
// revision and queued mutation are still needed for targeted recovery.
fn release_displaced_paths(draft: &mut Draft, writes: &[PushWrite]) {
    for (id, previous) in &draft.before {
        let Some(record) = previous else { continue };
        let Some(path) = record.remote_path_key.as_deref() else {
            continue;
        };
        if !record.is_dirty()
            || !record.local_known
            || record.local_path_key.as_deref() == Some(path)
        {
            continue;
        }
        // A batch can swap paths. Never replace an accepted row with its old snapshot.
        if writes.iter().any(|w| w.next.entry_id == *id)
            || !writes.iter().any(|w| w.claimed_path() == Some(path))
        {
            continue;
        }
        let mut displaced = record.clone();
        displaced.remote_path = None;
        draft.after.insert(id.clone(), Some(displaced.normalized()));
    }
}

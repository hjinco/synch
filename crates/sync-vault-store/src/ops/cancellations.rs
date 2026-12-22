//! A retired upload no longer has an entry to carry its transfer ID.
//! Keep only the IDs, scoped to this vault, outside the file indexes.
use super::{Draft, Invalid, Record};
use crate::{Tables, by_id};
use std::collections::BTreeSet;
use sync_content::v3::Id;

const FIELD: &str = "v3UploadCancellations";

pub(super) fn key(vault: Id) -> String {
    format!("@synch/v3/cancel/{vault}")
}

fn read(record: Option<&Record>) -> Result<BTreeSet<Id>, Invalid> {
    let Some(record) = record else {
        return Ok(BTreeSet::new());
    };
    let invalid = || Invalid("Invalid upload cancellation record".into());
    let mut row = record.clone();
    let value = row.extra.remove(FIELD).ok_or_else(invalid)?;
    if row != Record::empty(row.entry_id.clone()) {
        return Err(invalid());
    }
    serde_json::from_value(value).map_err(|_| invalid())
}

pub async fn upload_cancellations<S: Tables>(
    store: &S,
    vault: Id,
) -> Result<BTreeSet<Id>, S::Error> {
    let record = by_id(store, key(vault)).await?;
    Ok(read(record.as_ref())?)
}

// Always apply deltas to the transaction's current set. A watcher can
// retire another transfer while the network request is in flight.
pub(super) fn update(
    draft: &mut Draft,
    vault: Id,
    transfer: Id,
    confirmed: bool,
) -> Result<(), Invalid> {
    let key = key(vault);
    let mut ids = read(draft.get(&key))?;
    if confirmed {
        if !ids.remove(&transfer) {
            return Ok(());
        }
    } else {
        ids.insert(transfer);
    }
    let next = (!ids.is_empty()).then(|| {
        let mut record = Record::empty(key.clone());
        record.extra.insert(FIELD.into(), serde_json::json!(ids));
        record
    });
    draft.set(&key, next);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: u8) -> Id {
        format!("00000000-0000-4000-8000-{n:012}").parse().unwrap()
    }

    #[test]
    fn acknowledgements_are_idempotent_and_scoped_to_one_vault_and_transfer() {
        let mut draft = Draft::new(vec![]);
        let (a, b) = (id(1), id(2));
        update(&mut draft, a, id(3), false).unwrap();
        update(&mut draft, b, id(3), false).unwrap();
        update(&mut draft, a, id(4), false).unwrap();
        let row = draft.get(&key(a)).unwrap();
        assert!(!row.has_pending() && row.entry().is_none());
        let saved = serde_json::to_value(row).unwrap();
        let restored = serde_json::from_value(saved).unwrap();
        assert_eq!(read(Some(&restored)).unwrap(), [id(3), id(4)].into());
        for _ in 0..2 {
            update(&mut draft, a, id(3), true).unwrap();
        }
        assert_eq!(read(draft.get(&key(a))).unwrap(), [id(4)].into());
        assert_eq!(read(draft.get(&key(b))).unwrap(), [id(3)].into());
        update(&mut draft, a, id(4), true).unwrap();
        assert!(draft.get(&key(a)).is_none());
    }

    #[test]
    fn never_overwrite_an_unrelated_or_invalid_record() {
        let mut row = Record::empty(key(id(1)));
        row.extra
            .insert(FIELD.into(), serde_json::json!(["invalid"]));
        assert!(read(Some(&row)).is_err());
        row.extra.insert(FIELD.into(), serde_json::json!([id(2)]));
        row.local_known = true;
        let mut draft = Draft::new(vec![vec![row.clone()]]);
        for confirmed in [false, true] {
            assert!(update(&mut draft, id(1), id(2), confirmed).is_err());
            assert_eq!(draft.get(&row.entry_id), Some(&row));
        }
    }
}

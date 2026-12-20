//! Store reads. A query names its lookups and maps the records to rows.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    Invalid, Lookup,
    record::{Record, count},
    rows::sort_by_update,
};

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub enum Query {
    Remote(String),
    RemoteAt(String),
    Remotes,
    Local(String),
    LocalAt(String),
    Locals,
    Entry(String),
    /// The visible local file, or a remote file that no local file displaced.
    EntryAt(String),
    Entries,
    State(String),
    /// One snapshot per ID, in order.
    States(Vec<String>),
    Dirty(String),
    /// Pending mutations in the host's queue order.
    Pending {
        limit: Option<u32>,
        exclude: Vec<String>,
    },
    Blocked(String),
    ReconcileStates,
    Progress,
}

impl Query {
    pub fn lookups(&self) -> Vec<Lookup> {
        let id = |id: &String| Lookup::Id(id.clone());
        match self {
            Self::Remote(i) | Self::Local(i) | Self::Entry(i) | Self::State(i) | Self::Dirty(i) => {
                vec![id(i)]
            }
            Self::States(ids) => ids.iter().map(id).collect(),
            Self::RemoteAt(path) => vec![Lookup::RemotePath(path.clone())],
            Self::LocalAt(path) => vec![Lookup::LocalPath(path.clone())],
            Self::EntryAt(path) => entry_lookups(path).into(),
            Self::Pending { limit, exclude } => vec![Lookup::Pending {
                limit: *limit,
                exclude: exclude.clone(),
            }],
            Self::Blocked(reason) => vec![Lookup::Blocked(reason.clone())],
            Self::Remotes
            | Self::Locals
            | Self::Entries
            | Self::ReconcileStates
            | Self::Progress => {
                vec![Lookup::All]
            }
        }
    }

    /// `rows` follows [`Self::lookups`].
    pub fn answer(&self, rows: Vec<Vec<Record>>) -> Result<Value, Invalid> {
        if rows.len() != self.lookups().len() {
            return Err(Invalid("Store returned the wrong number of rows.".into()));
        }
        for record in rows.iter().flatten() {
            record.validate_v3()?;
        }
        let mut rows = rows.into_iter();
        Ok(match self {
            Self::Remote(_) | Self::RemoteAt(_) => json(one(&mut rows).and_then(|r| r.remote())),
            Self::Local(_) | Self::LocalAt(_) => json(local_row(&mut rows)),
            Self::Entry(_) => json(one(&mut rows).and_then(|r| r.entry())),
            Self::State(_) => json(one(&mut rows).map(|r| r.state())),
            Self::Dirty(_) => json(one(&mut rows).and_then(|r| r.pending())),
            Self::EntryAt(path) => json(entry_at(path, &mut rows)),
            Self::States(_) => json(
                rows.map(|found| found.into_iter().next().map(|r| r.state()))
                    .collect::<Vec<_>>(),
            ),
            Self::Pending { .. } | Self::Blocked(_) => json(
                all(rows)
                    .iter()
                    .filter_map(Record::pending)
                    .collect::<Vec<_>>(),
            ),
            Self::Remotes => {
                let mut found: Vec<_> = all(rows).iter().filter_map(Record::remote).collect();
                sort_by_update(&mut found, |r| (r.updated_at, &r.entry_id));
                json(found)
            }
            Self::Locals => {
                let mut found: Vec<_> = all(rows).iter().filter_map(Record::local).collect();
                sort_by_update(&mut found, |r| (r.updated_at, &r.entry_id));
                json(found)
            }
            Self::Entries => {
                let mut found: Vec<_> = all(rows).iter().filter_map(Record::entry).collect();
                sort_by_update(&mut found, |r| (r.updated_at, &r.entry_id));
                json(found)
            }
            Self::ReconcileStates => json(
                all(rows)
                    .iter()
                    .map(Record::reconcile_state)
                    .collect::<Vec<_>>(),
            ),
            Self::Progress => json(count(&all(rows))),
        })
    }
}

pub(super) fn entry_lookups(path: &str) -> [Lookup; 2] {
    [
        Lookup::LocalPath(path.into()),
        Lookup::RemotePath(path.into()),
    ]
}

pub(super) fn entry_at(
    path: &str,
    rows: &mut impl Iterator<Item = Vec<Record>>,
) -> Option<super::EntryRow> {
    let local = one(rows);
    let remote = one(rows);
    match (local, remote) {
        (Some(local), _) if local.local_known => local.entry(),
        (_, Some(remote))
            if remote.remote_known
                && (!remote.local_known || remote.local_path.as_deref() == Some(path)) =>
        {
            remote.entry()
        }
        _ => None,
    }
}

pub(super) fn local_row(rows: &mut impl Iterator<Item = Vec<Record>>) -> Option<crate::Row> {
    one(rows).and_then(|record| record.local())
}

fn one(rows: &mut impl Iterator<Item = Vec<Record>>) -> Option<Record> {
    rows.next().unwrap_or_default().into_iter().next()
}

fn all(rows: impl Iterator<Item = Vec<Record>>) -> Vec<Record> {
    rows.flatten().collect()
}

/// JavaScript numbers have no integer type. Write integral values as integers
/// so callers can read counts and sizes as integers, as they did from JSON.
fn json(value: impl Serialize) -> Value {
    integral(serde_json::to_value(value).unwrap_or(Value::Null))
}

fn integral(value: Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(n)
                if !number.is_i64() && !number.is_u64() && sync_platform::is_safe_integer(n) =>
            {
                (n as i64).into()
            }
            _ => Value::Number(number),
        },
        Value::Array(items) => Value::Array(items.into_iter().map(integral).collect()),
        Value::Object(map) => {
            Value::Object(map.into_iter().map(|(k, v)| (k, integral(v))).collect())
        }
        other => other,
    }
}

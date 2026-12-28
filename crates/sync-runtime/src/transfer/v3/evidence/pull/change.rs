//! A comparison only sees equality among three names and three digests.
//! Number each distinct value by its first position, then discard the keys.
use super::*;
use crate::execution::projection::fields;
use sync_core::{
    Digest, File, PathId,
    incoming::{Edit, Head, Journal, Snapshot, Source},
    planner::{
        Planner,
        pull::Comparison,
        state::{Image, Revision, View},
    },
};

fn path(image: Option<Image>) -> Option<PathId> {
    match image? {
        Image::File(file) => Some(file.path),
        Image::Whole(name) => Some(name),
        _ => None,
    }
}

fn digest(image: Option<Image>) -> Option<Digest> {
    match image? {
        Image::File(file) => Some(file.digest),
        _ => None,
    }
}

fn slot<T: Eq + Copy>(key: T, base: Option<T>, local: Option<T>) -> t::Slot {
    if base == Some(key) {
        t::Slot::Base
    } else if local == Some(key) {
        t::Slot::Local
    } else {
        t::Slot::Remote
    }
}

pub(in crate::transfer::v3) fn comparison<M>(input: &Comparison<M>) -> t::Comparison {
    let view = input.view;
    let base = view.base.map(|r| r.image);
    let local = view.local;
    let name = |key| slot(key, path(base), path(local));
    let project = |image| match image {
        Image::Deleted => t::Image::Deleted,
        Image::Whole(p) => t::Image::Whole(name(p)),
        Image::File(file) => t::Image::File {
            path: name(file.path),
            content: slot(file.digest, digest(base), digest(local)),
        },
        Image::Unverified { .. } => t::Image::Unverified,
    };
    t::Comparison {
        base: base.map(project),
        local: local.map(project),
        remote: view.remote.map(|r| project(r.image)),
        same_root: view.same_root,
        same_digest: input.same_digest,
        length: match (input.previous_length, input.incoming_length) {
            (None, _) => t::Length::NoPrevious,
            (_, None) => t::Length::NoIncoming,
            (Some(a), Some(b)) if a == b => t::Length::Equal,
            _ => t::Length::Different,
        },
        merge: input.merge.is_some(),
    }
}

fn restore(input: t::Comparison, direct: bool) -> Comparison<()> {
    let slot = |s| match s {
        t::Slot::Base => 1u8,
        t::Slot::Local => 2,
        t::Slot::Remote => 3,
    };
    let name = |s| PathId(slot(s).into());
    let image = |token| match token {
        t::Image::Deleted => Image::Deleted,
        t::Image::File { path, content } => Image::File(File {
            path: name(path),
            digest: Digest([slot(content); 32]),
        }),
        t::Image::Whole(path) => Image::Whole(name(path)),
        t::Image::Unverified => Image::Unverified {
            path: None,
            digest: None,
        },
    };
    let (previous_length, incoming_length) = match input.length {
        t::Length::NoPrevious => (None, None),
        t::Length::NoIncoming => (Some(1), None),
        t::Length::Equal => (Some(1), Some(1)),
        t::Length::Different => (Some(1), Some(2)),
    };
    Comparison {
        view: View {
            base: input.base.map(|x| Revision {
                revision: 1,
                image: image(x),
            }),
            local: input.local.map(image),
            remote: input.remote.map(|x| Revision {
                revision: if direct { 2 } else { 3 },
                image: image(x),
            }),
            same_root: input.same_root,
        },
        same_digest: input.same_digest,
        previous_length,
        incoming_length,
        merge: input.merge.then_some(()),
    }
}

mirror! {
    Journal => t::Journal { Missing, Base, ReleasedBase, Replay, Other }
    Head => t::Head { Versioned, Whole, Deletion, MarkedLegacy, Legacy, RecordedDeletion }
}

fields! {
    Edit => t::Edit { matches_source, possible_echo, queued, displacing }
    Source => t::Source {
        deleted, has_digest, same_content_as_base, same_path_as_base, legacy_identity_matches
    }
    Snapshot => t::Snapshot {
        has_base, base_deleted, base_named, legacy_base, journal, source, edit, head,
        direct_successor, renamed, rotated_payload, config_delete, editable
    }
}

pub(in crate::transfer::v3) fn change<M>(
    s: Snapshot,
    compare: Option<t::Comparison>,
    result: Option<&Plan<M>>,
) -> Pull {
    let Some(plan) = result else {
        return Pull::PlanFailed;
    };
    Pull::Change {
        snapshot: s.cast(),
        compare,
        result: plan.project(),
    }
}

pub(super) fn replay(s: t::Snapshot, compare: Option<t::Comparison>) -> Result<Pull, &'static str> {
    let mut consumed = None;
    let plan = Planner::change(s.cast(), || {
        consumed = compare;
        let input = compare.ok_or("Missing incoming comparison")?;
        let value = restore(input, s.direct_successor);
        if comparison(&value) != input {
            return Err("Inconsistent comparison aliases");
        }
        Ok(value)
    })?;
    Ok(Pull::Change {
        snapshot: s,
        compare: consumed,
        result: (&plan).project(),
    })
}

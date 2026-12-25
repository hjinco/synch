//! Build each history and its durable obligations together. Expected files
//! come from the edits we made, never from a resolution or an emitted action.
use std::collections::{BTreeMap, BTreeSet};
use sync_core::{Digest, EntryId, File, Head, Observation, PathId, Policy};

pub struct Random(u64);

impl Random {
    pub fn new(seed: u64) -> Self {
        Self(seed)
    }

    pub fn pick(&mut self, bound: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (self.0 >> 32) as usize % bound
    }

    pub fn shuffle<T>(&mut self, items: &mut [T]) {
        for i in (1..items.len()).rev() {
            items.swap(i, self.pick(i + 1));
        }
    }
}

// Identities and path keys of extra files are allocated by the fixture host
// in disjoint ranges, independently of the worker completion order.
pub fn copy_id(id: EntryId) -> EntryId {
    EntryId(10_000 + id.0)
}
pub fn recreated(id: EntryId) -> EntryId {
    EntryId(20_000 + id.0)
}
pub fn spare(id: EntryId) -> PathId {
    PathId(30_000 + id.0)
}

fn bytes(id: EntryId, version: u8) -> Digest {
    let mut digest = [version; 32];
    digest[..16].copy_from_slice(&id.0.to_le_bytes());
    Digest(digest)
}

fn file(id: EntryId, version: u8) -> File {
    File {
        path: PathId(id.0),
        digest: bytes(id, version),
    }
}

fn at(source: File, path: PathId) -> File {
    File { path, ..source }
}
fn installed(id: EntryId) -> Head {
    Head {
        revision: 1,
        content: Some(file(id, 0)),
    }
}
fn next(base: Head, content: Option<File>) -> Head {
    Head {
        revision: base.revision + 1,
        content,
    }
}

#[derive(Clone, Default)]
pub struct Case {
    pub rows: Vec<(EntryId, Observation)>,
    pub expected: BTreeMap<EntryId, Head>,
    pub mergeable: BTreeSet<EntryId>,
}

impl Case {
    fn expect(&mut self, id: EntryId, remote: Head, want: Option<File>) {
        let head = if want == remote.content {
            remote
        } else {
            next(remote, want)
        };
        assert!(self.expected.insert(id, head).is_none());
    }

    fn row(
        &mut self,
        id: EntryId,
        base: Head,
        local: Option<File>,
        remote: Head,
        want: Option<File>,
    ) {
        let same_root = base.content.map(|f| f.digest) == remote.content.map(|f| f.digest);
        self.rows.push((
            id,
            Observation {
                base,
                local,
                remote,
                same_root,
                policy: Policy::default(),
            },
        ));
        self.expect(id, remote, want);
    }

    fn preserve(&mut self, id: EntryId, edited: File) {
        let copy = copy_id(id);
        self.expect(copy, Head::NEW, Some(at(edited, PathId(copy.0))));
    }

    // mode 0 is binary, 1 is overlapping text, 2 is disjoint text.
    fn overlap(&mut self, id: EntryId, local: File, target: File, mode: usize) {
        let wanted = if mode == 2 {
            self.mergeable.insert(id);
            File {
                digest: merged(id),
                ..target
            }
        } else {
            self.preserve(id, local);
            target
        };
        let base = installed(id);
        self.row(
            id,
            base,
            Some(local),
            next(base, Some(target)),
            Some(wanted),
        );
        self.rows.last_mut().unwrap().1.policy.merge_text = mode != 0;
    }

    // Permute a set of occupied names or move the tail into a free name.
    // Local and remote writers may independently edit the moved files.
    fn incoming(&mut self, rng: &mut Random, ids: &[EntryId], cycle: bool) {
        for (n, &id) in ids.iter().enumerate() {
            let path = if let Some(other) = ids.get(n + 1) {
                PathId(other.0)
            } else if cycle {
                PathId(ids[0].0)
            } else {
                spare(id)
            };
            let base = installed(id);
            let original = file(id, 0);
            let edited = file(id, 1);
            let moved = at(original, path);
            let changed = at(file(id, 2), path);
            match rng.pick(8) {
                0 => self.row(
                    id,
                    base,
                    Some(edited),
                    next(base, Some(moved)),
                    Some(at(edited, path)),
                ),
                1 => self.row(id, base, None, next(base, Some(changed)), Some(changed)),
                2 => self.row(
                    id,
                    base,
                    Some(original),
                    next(base, Some(changed)),
                    Some(changed),
                ),
                3 => self.row(
                    id,
                    base,
                    Some(at(original, spare(EntryId(id.0 + 1000)))),
                    next(base, Some(moved)),
                    Some(moved),
                ),
                m @ 4..=6 => self.overlap(id, edited, changed, m - 4),
                _ => self.row(
                    id,
                    base,
                    Some(original),
                    next(base, Some(moved)),
                    Some(moved),
                ),
            }
        }
    }

    fn outgoing(&mut self, rng: &mut Random, ids: &[EntryId]) {
        for (n, &id) in ids.iter().enumerate() {
            let edited = file(id, rng.pick(2) as u8);
            let destination = match ids.get(n + 1) {
                Some(next) => Some(at(edited, PathId(next.0))),
                None if rng.pick(2) == 0 => None,
                None => Some(at(edited, spare(id))),
            };
            self.row(id, installed(id), destination, installed(id), destination);
        }
    }

    fn deletion(&mut self, rng: &mut Random, id: EntryId) {
        let base = installed(id);
        let local = match rng.pick(4) {
            0 => None,
            1 => base.content,
            2 => Some(file(id, 1)),
            _ => Some(at(file(id, 0), spare(id))),
        };
        if let Some(edit) = local
            && Some(edit) != base.content
        {
            self.preserve(id, edit);
        }
        self.row(id, base, local, next(base, None), None);
    }

    // A new identity occupying the source must survive a conflict on the
    // locally renamed file, including when a later publication frees the name.
    fn reuse(&mut self, id: EntryId, draft: EntryId) {
        let base = installed(id);
        let edited = at(file(id, 1), spare(id));
        let incoming = file(id, 2);
        self.preserve(id, edited);
        self.row(
            id,
            base,
            Some(edited),
            next(base, Some(incoming)),
            Some(at(incoming, edited.path)),
        );
        let new = Some(at(file(draft, 1), PathId(id.0)));
        self.row(draft, Head::NEW, new, Head::NEW, new);
    }

    fn collision(&mut self, id: EntryId, draft: EntryId) {
        let published = file(id, 2);
        self.row(
            id,
            Head::NEW,
            None,
            next(Head::NEW, Some(published)),
            Some(published),
        );
        let new = at(file(draft, 1), published.path);
        self.row(
            draft,
            Head::NEW,
            Some(new),
            Head::NEW,
            Some(at(new, spare(draft))),
        );
    }

    fn recreate(&mut self, id: EntryId, restore: bool) {
        let tombstone = next(installed(id), None);
        let new = file(id, 1);
        let remote = if restore {
            next(tombstone, Some(new))
        } else {
            tombstone
        };
        self.row(id, tombstone, Some(new), remote, remote.content);
        let fresh = recreated(id);
        self.expect(
            fresh,
            Head::NEW,
            Some(if restore { at(new, spare(fresh)) } else { new }),
        );
    }

    pub fn swaps() -> Self {
        let mut case = Self::default();
        for n in 1..=6 {
            let id = EntryId(n);
            let path = PathId(if n % 2 == 0 { n - 1 } else { n + 1 });
            let base = installed(id);
            let target = Some(at(file(id, 0), path));
            case.row(id, base, base.content, next(base, target), target);
        }
        case
    }

    pub fn generate(seed: u64) -> Self {
        let mut rng = Random::new(seed);
        let mut case = Self::default();
        for block in 0..(2 + rng.pick(5)) {
            let id = EntryId(1 + block as u128 * 16);
            let mut ids: Vec<_> = (0..2 + rng.pick(5))
                .map(|i| EntryId(id.0 + i as u128))
                .collect();
            rng.shuffle(&mut ids);
            match rng.pick(10) {
                0 => case.incoming(&mut rng, &ids, true),
                1 => case.incoming(&mut rng, &ids, false),
                2 => case.outgoing(&mut rng, &ids),
                3 => case.reuse(ids[0], ids[1]),
                4 => case.collision(ids[0], ids[1]),
                5 => case.recreate(id, rng.pick(2) == 0),
                6 => case.deletion(&mut rng, id),
                7 => {
                    let base = installed(id);
                    let moved = at(file(id, 0), spare(id));
                    case.row(
                        id,
                        base,
                        Some(moved),
                        next(base, Some(file(id, 2))),
                        Some(at(file(id, 2), moved.path)),
                    );
                }
                8 => {
                    let base = installed(id);
                    let moved = at(file(id, 0), spare(id));
                    // Re-encryption of identical plaintext cannot be proved
                    // to be a metadata-only move.
                    case.row(
                        id,
                        base,
                        Some(file(id, 1)),
                        next(base, Some(moved)),
                        Some(moved),
                    );
                    case.rows.last_mut().unwrap().1.same_root = false;
                    case.preserve(id, file(id, 1));
                }
                _ => case.overlap(id, file(id, 1), file(id, 2), rng.pick(3)),
            }
        }
        rng.shuffle(&mut case.rows);
        case
    }

    /// A second device remained at the common base until after publication.
    pub fn offline_peer(&self) -> Self {
        let mut peer = Self::default();
        for (&id, &remote) in &self.expected {
            let base = self
                .rows
                .iter()
                .find(|r| r.0 == id)
                .map_or(Head::NEW, |r| r.1.base);
            peer.row(id, base, base.content, remote, remote.content);
        }
        peer
    }
}

pub fn merged(id: EntryId) -> Digest {
    bytes(id, 3)
}

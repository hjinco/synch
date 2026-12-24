//! Each name has at most one successor. A closed chain is a candidate
//! for a joint move only after the host proves every source and destination.
use alloc::{collections::BTreeMap, string::String, vec::Vec};

pub(super) enum Link<K> {
    Vacant,
    Owner(K),
    Boundary,
}

pub(super) enum End<K> {
    Vacant,
    Boundary(K),
    Cycle(Vec<K>),
}

/// Walk once per component, without recursion. A boundary is a previously
/// classified or unknown owner. Its own edge must not join the open chain.
pub(super) fn walk<K: Copy + Ord>(
    mut current: K,
    mut follow: impl FnMut(K) -> Link<K>,
) -> (Vec<K>, End<K>) {
    let mut chain = Vec::new();
    let mut seen = BTreeMap::new();
    let end = loop {
        if let Some(begin) = seen.insert(current, chain.len()) {
            break End::Cycle(chain.split_off(begin));
        }
        let link = follow(current);
        if matches!(link, Link::Boundary) {
            break End::Boundary(current);
        }
        chain.push(current);
        if let Link::Owner(next) = link {
            current = next;
        } else {
            break End::Vacant;
        }
    };
    (chain, end)
}

/// Project only closed rotations when the host already handles open chains
/// through indexed ownership checks. Never infer a move from a shared digest.
pub fn cycles<K: Copy + Ord>(edges: impl IntoIterator<Item = (K, K)>) -> Vec<Vec<K>> {
    let mut remaining: BTreeMap<_, _> = edges.into_iter().collect();
    let mut cycles = Vec::new();
    while let Some(&start) = remaining.keys().next() {
        let (_, end) = walk(start, |key| {
            remaining.remove(&key).map_or(Link::Boundary, Link::Owner)
        });
        if let End::Cycle(cycle) = end
            && cycle.len() > 1
        {
            cycles.push(cycle);
        }
    }
    cycles
}

// In reverse edge order each next file moves into the current vacancy.
// Use a boundary between different digests so a missing source cannot
// imitate an already completed prefix. IDs make replay order stable.
pub fn order<T>(items: &mut [T], key: impl Fn(&T) -> (&str, &str)) {
    items.reverse();
    let pivot = (0..items.len())
        .filter(|&i| key(&items[i]).1 != key(&items[(i + 1) % items.len()]).1)
        .min_by_key(|&i| key(&items[i]).0);
    if let Some(i) = pivot {
        items.rotate_left(i);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Position {
    Original,
    Vacant { gap: usize, staged: bool },
    Installed,
}

// The only valid interruption is a prefix of installed destinations,
// followed by one gap (or two during a staged move), then intact sources.
pub fn position(
    original: &[&str],
    observed: &[Option<String>],
    journaled: bool,
) -> Option<Position> {
    if original.len() < 2 || original.len() != observed.len() {
        return None;
    }
    let mut untouched = true;
    let mut finished = true;
    let mut vacancy = None;
    let mut staged = false;
    for (i, hash) in observed.iter().enumerate() {
        match hash.as_deref() {
            None if !journaled || original[0] == original[1] => return None,
            None => match vacancy {
                None if finished => vacancy = Some(i),
                Some(gap) if i == gap + 1 => staged = true,
                _ => return None,
            },
            Some(hash) if vacancy.is_some() => {
                if hash != original[i] {
                    return None;
                }
            }
            Some(hash) => {
                untouched &= hash == original[i];
                finished &= hash == original[(i + 1) % original.len()];
            }
        }
    }
    if let Some(gap) = vacancy {
        Some(Position::Vacant { gap, staged })
    } else if finished && (untouched || journaled) {
        Some(Position::Installed)
    } else {
        untouched.then_some(Position::Original)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::{borrow::ToOwned, string::ToString, vec};

    #[test]
    fn only_closed_components_rotate_once() {
        assert_eq!(
            cycles([
                ("a", "b"),
                ("b", "c"),
                ("c", "d"),
                ("d", "b"),
                ("e", "c"),
                ("f", "g"),
                ("g", "f"),
                ("h", "i"),
                ("j", "j")
            ]),
            [vec!["b", "c", "d"], vec!["f", "g"]]
        );
    }

    #[test]
    fn a_long_cycle_does_not_need_recursion() {
        let names: Vec<_> = (0..10_000).map(|i| i.to_string()).collect();
        let edges = names.iter().map(String::as_str);
        let groups = cycles(edges.clone().zip(edges.cycle().skip(1)));
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].len(), names.len());
    }

    #[test]
    fn resume_requires_a_journal_and_an_exact_prefix() {
        use Position::*;
        let classify = |disk: [Option<&str>; 3], journaled| {
            position(
                &["a", "b", "c"],
                &disk.map(|h| h.map(str::to_owned)),
                journaled,
            )
        };
        let [a, b, c] = ["a", "b", "c"].map(Some);
        assert_eq!(classify([a, b, c], false), Some(Original));
        assert_eq!(classify([b, c, a], false), None);
        assert_eq!(classify([b, c, a], true), Some(Installed));
        assert_eq!(classify([b, None, c], false), None);
        assert_eq!(
            classify([b, None, c], true),
            Some(Vacant {
                gap: 1,
                staged: false
            })
        );
        assert_eq!(
            classify([b, None, None], true),
            Some(Vacant {
                gap: 1,
                staged: true
            })
        );
        assert_eq!(classify([a, None, c], true), None);
        assert_eq!(classify([None, b, None], true), None);
        assert_eq!(classify([None, b, a], true), None);
        assert_eq!(position(&["x", "x"], &[None, Some("x".into())], true), None);
    }

    #[test]
    fn repeated_hashes_choose_the_same_distinguishable_first_move() {
        let mut sides = [("a", "x"), ("b", "y"), ("c", "x")];
        for _ in 0..3 {
            sides.rotate_left(1);
            let mut planned = sides;
            order(&mut planned, |&s| s);
            assert_eq!(planned, [("b", "y"), ("a", "x"), ("c", "x")]);
        }
    }
}

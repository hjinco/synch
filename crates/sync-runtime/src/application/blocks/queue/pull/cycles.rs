//! Each blocked rename has one destination. Walk every edge at most once,
//! even for long open chains. Only the closed suffix can rotate.
use std::collections::BTreeMap;

pub(super) fn cycles<'a>(edges: impl IntoIterator<Item = (&'a str, &'a str)>) -> Vec<Vec<&'a str>> {
    let mut remaining: BTreeMap<_, _> = edges.into_iter().collect();
    let mut cycles = Vec::new();
    while let Some(&start) = remaining.keys().next() {
        let mut path = Vec::new();
        let mut current = start;
        while let Some(next) = remaining.remove(current) {
            path.push(current);
            current = next;
        }
        if let Some(i) = path.iter().position(|&p| p == current)
            && path.len() - i > 1
        {
            cycles.push(path.split_off(i));
        }
    }
    cycles
}

#[cfg(test)]
mod tests {
    use super::*;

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
}

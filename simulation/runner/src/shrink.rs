use crate::scenarios::Scenario;

// Remove contiguous chunks while retaining the same failure and any
// prerequisites (for example, a create before a rename).
pub fn minimize(mut s: Scenario, fails: impl Fn(&Scenario) -> bool) -> Scenario {
    fn reduce<T>(
        s: &mut Scenario,
        events: impl Fn(&mut Scenario) -> &mut Vec<T>,
        fails: &impl Fn(&Scenario) -> bool,
    ) {
        let mut width = events(s).len();
        while width > 0 {
            let mut start = 0;
            while start + width <= events(s).len() {
                let mut candidate = s.clone();
                events(&mut candidate).drain(start..start + width);
                if candidate.valid() && fails(&candidate) {
                    *s = candidate;
                } else {
                    start += 1;
                }
            }
            width /= 2;
        }
    }
    if s.timeline.is_some() {
        reduce(&mut s, |s| s.timeline.as_mut().unwrap(), &fails);
    }
    reduce(&mut s, |s| &mut s.actions, &fails);
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scenarios::Action::*;
    #[test]
    fn reduction_preserves_the_required_create_and_failure() {
        let mut s = Scenario::generate(1);
        s.actions = vec![(0, Pull), (1, Save(3)), (0, Reopen), (1, Delete), (1, Scan)];
        let reduced = minimize(s, |candidate| {
            assert!(candidate.valid());
            candidate.actions.iter().any(|(_, a)| matches!(a, Delete))
        });
        assert!(reduced.timeline.unwrap().is_empty());
        assert!(matches!(&reduced.actions[..], [(1, Save(3)), (1, Delete)]));
    }
}

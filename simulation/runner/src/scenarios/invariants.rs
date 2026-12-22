use super::{Files, LOCAL, MOVED, NOTE, Outcome, Race, Result, World};

fn check_contents(mut files: Files, expected: &Files, race: Race) -> Result<()> {
    let copy = match race {
        Race::Overlap => Some(b"competing\n\nbody\n".as_slice()),
        Race::DeleteFirst => Some(LOCAL),
        _ => None,
    };
    if let Some(bytes) = copy {
        let path = files
            .keys()
            .find(|p| p.starts_with("note (conflict ") && p.ends_with(").md"))
            .cloned()
            .ok_or("missing conflict copy")?;
        if files.remove(&path).as_deref() != Some(bytes) {
            return Err("conflict bytes changed".into());
        }
    }
    for (path, bytes) in expected {
        let Some(actual) = files.remove(path) else {
            return Err(format!("missing file {path}").into());
        };
        if actual != *bytes {
            return Err(format!("wrong file contents at {path}").into());
        }
    }
    if let Some(path) = files.keys().next() {
        return Err(format!("unexpected file {path}").into());
    }
    Ok(())
}

pub(super) fn verify(
    world: &mut World,
    race: Race,
    original_id: &str,
    expected: Files,
) -> Result<Outcome> {
    let outcome = Outcome {
        timeline: None,
        files: world.files(0),
        ids: world.verify_store(0)?,
        writes: world.writes(),
    };
    check_contents(outcome.files.clone(), &expected, race)?;
    let path = match race {
        Race::RenameFirst | Race::EditBeforeRename => MOVED,
        _ => NOTE,
    };
    if matches!(race, Race::DeleteFirst) {
        if outcome.ids.values().any(|id| id == original_id) {
            return Err("deleted identity resurrected".into());
        }
    } else if outcome.ids.get(path).map(String::as_str) != Some(original_id) {
        return Err("note identity changed".into());
    }
    // A fresh replica has no local history or cache that could mask lost
    // server state. It must be able to rebuild the same vault from scratch.
    let fresh = world.join()?;
    world.pull(fresh)?;
    for pass in 0..2 {
        if pass == 1 {
            for i in 0..=fresh {
                world.scan(i)?;
                world.push(i)?;
            }
            world.pull_all()?;
        }
        for i in 0..=fresh {
            if world.files(i) != outcome.files || world.verify_store(i)? != outcome.ids {
                return Err(format!("divergent peer {i} on pass {pass}").into());
            }
        }
        if world.writes() != outcome.writes {
            return Err(format!("unexpected server writes on verification pass {pass}").into());
        }
    }
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::super::{ORIGINAL, REMOTE};
    use super::*;
    #[test]
    fn a_consistently_wrong_vault_is_still_a_failure() {
        let expected = Files::from([(NOTE.into(), REMOTE.to_vec())]);
        assert!(check_contents(Files::new(), &expected, Race::Merge).is_err());
        assert!(check_contents(expected.clone(), &expected, Race::Overlap).is_err());
        let mut conflict = Files::from([("note (conflict 1).md".into(), LOCAL.to_vec())]);
        check_contents(conflict.clone(), &Files::new(), Race::DeleteFirst).unwrap();
        conflict.insert(NOTE.into(), ORIGINAL.to_vec());
        assert!(check_contents(conflict.clone(), &Files::new(), Race::DeleteFirst).is_err());
        conflict.remove(NOTE);
        conflict.insert("note (conflict 2).md".into(), LOCAL.to_vec());
        assert!(check_contents(conflict.clone(), &Files::new(), Race::DeleteFirst).is_err());
        conflict.remove("note (conflict 1).md");
        conflict.values_mut().next().unwrap().clear();
        assert!(check_contents(conflict, &Files::new(), Race::DeleteFirst).is_err());
    }
}

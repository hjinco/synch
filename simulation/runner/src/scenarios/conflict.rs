use super::{Files, LOCAL, MOVED, NOTE, REMOTE, Race, Result, Scenario, World};

pub(super) fn race(s: &Scenario, world: &World, expected: &mut Files) -> Result<()> {
    use Race::*;
    let [a, b] = s.writers;
    match s.race {
        DeleteFirst => world.delete(a, NOTE)?,
        RenameFirst => world.rename(a, NOTE, MOVED)?,
        _ => world.write(a, NOTE, REMOTE)?,
    }
    match s.race {
        EditBeforeDelete => world.delete(b, NOTE)?,
        EditBeforeRename => world.rename(b, NOTE, MOVED)?,
        Overlap => world.write(b, NOTE, b"competing\n\nbody\n")?,
        _ => world.write(b, NOTE, LOCAL)?,
    }
    let before = world.cursor();
    if matches!(s.race, ConcurrentMerge) {
        // Both peers submit the same base. The first commit depends on I/O
        // order, but both interleavings must preserve both disjoint edits.
        world.push_all()?;
        if world.stale_rejections() != 1 {
            return Err("expected one stale base rejection".into());
        }
        world.pull_all()?;
    } else {
        world.sync_in_order(a, b)?;
    }
    let commits = if matches!(s.race, EditBeforeDelete) {
        1
    } else {
        2
    };
    if world.cursor() != before + commits {
        return Err(format!(
            "unexpected commit count for {:?}: {}",
            s.race,
            world.cursor() - before
        )
        .into());
    }
    let (name, bytes): (&str, &[u8]) = match s.race {
        Merge | ConcurrentMerge => (NOTE, "updated\n\n본문\n".as_bytes()),
        RenameFirst => (MOVED, LOCAL),
        EditBeforeRename => (MOVED, REMOTE),
        EditBeforeDelete | Overlap => (NOTE, REMOTE),
        DeleteFirst => return Ok(()),
    };
    expected.insert(name.into(), bytes.to_vec());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scenarios::ORIGINAL;

    #[test]
    fn first_revision_without_a_retained_base_keeps_a_conflict_copy() -> Result<()> {
        let world = World::pair()?;
        world.seed(&[(NOTE, ORIGINAL)])?;
        world.write(0, NOTE, REMOTE)?;
        world.write(1, NOTE, LOCAL)?;
        world.sync_in_order(0, 1)?;
        let mut files = world.files(0);
        assert_eq!(files, world.files(1));
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        assert_eq!(files.remove(NOTE).as_deref(), Some(REMOTE));
        assert_eq!(files.len(), 1);
        let (path, bytes) = files.pop_first().unwrap();
        assert!(path.starts_with("note (conflict "));
        assert_eq!(bytes, LOCAL);
        Ok(())
    }
}

use super::{Action, Files, Result, Scenario, World};

// Each device owns a private note in addition to the contested note. Apply
// the same user intent to an independent model, even across offline restarts.
pub(super) fn background(s: &Scenario, world: &mut World, expected: &mut Files) -> Result<()> {
    let mut names: Vec<_> = (0..s.peers).map(|i| format!("device-{i}.md")).collect();
    for &(i, action) in &s.actions {
        let path = &mut names[i];
        match action {
            Action::Save(version) => {
                let bytes = format!("offline {i} revision {version} 📝\n").into_bytes();
                world.write(i, path, bytes.clone())?;
                expected.insert(path.clone(), bytes);
            }
            Action::Rename => {
                let bytes = expected.remove(path).ok_or("invalid rename")?;
                let new = format!("moved/{path}");
                world.rename(i, path, &new)?;
                expected.insert(new.clone(), bytes);
                *path = new;
            }
            Action::Delete => {
                expected.remove(path).ok_or("invalid delete")?;
                world.delete(i, path)?;
            }
            Action::Pull => world.pull(i)?,
            Action::Push => world.push(i)?,
            Action::Reopen => world.reopen(i)?,
            Action::Scan => world.scan(i)?,
        }
    }
    world.push_all()?;
    world.pull_all()
}

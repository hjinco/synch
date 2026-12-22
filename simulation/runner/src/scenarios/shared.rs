//! Execute the same user actions and check the same outcomes as Wasm E2E.
use super::{Result, World};
use serde::Deserialize;
use std::collections::HashSet;
use sync_simulation_host::{Error, Unresolved, harness::Fault};

const CASES: &str = include_str!("../../scenarios.json");

#[derive(Deserialize)]
#[serde(untagged)]
enum Content {
    Text(String),
    Binary(Vec<u8>),
}

impl Content {
    fn bytes(&self) -> &[u8] {
        match self {
            Self::Text(text) => text.as_bytes(),
            Self::Binary(bytes) => bytes,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    path: String,
    content: Content,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expected {
    path: String,
    content: Content,
    from: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Device {
    A = 0,
    B = 1,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Write {
        device: Device,
        path: String,
        content: Content,
    },
    Rename {
        device: Device,
        from: String,
        to: String,
    },
    Delete {
        device: Device,
        path: String,
    },
    Reopen {
        device: Device,
    },
    LoseCommitReply {
        device: Device,
    },
}

impl Action {
    fn valid_paths(&self) -> bool {
        match self {
            Self::Write { path, .. } | Self::Delete { path, .. } => !path.is_empty(),
            Self::Rename { from, to, .. } => !from.is_empty() && !to.is_empty(),
            Self::Reopen { .. } | Self::LoseCommitReply { .. } => true,
        }
    }

    fn apply(&self, world: &mut World, unconfirmed: &mut HashSet<Device>) -> Result<()> {
        match self {
            Self::Write {
                device,
                path,
                content,
            } => {
                let result = world.write(*device as usize, path, content.bytes());
                // The disk write succeeded. A watcher may have to wait for the
                // original receipt before it can queue the next revision.
                if unconfirmed.contains(device)
                    && matches!(result, Err(Error::Unresolved(Unresolved::Revision)))
                    && world.files(*device as usize).get(path).map(Vec::as_slice)
                        == Some(content.bytes())
                {
                    return Ok(());
                }
                result
            }
            Self::Rename { device, from, to } => world.rename(*device as usize, from, to),
            Self::Delete { device, path } => world.delete(*device as usize, path),
            Self::Reopen { device } => world.reopen(*device as usize),
            Self::LoseCommitReply { device } => {
                let before = world.cursor();
                world.interrupt(*device as usize, Fault::AfterCommit)?;
                if world.cursor() <= before {
                    return Err("lost reply did not follow an accepted change".into());
                }
                unconfirmed.insert(*device);
                Ok(())
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Order {
    AFirst,
    BFirst,
    Together,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    name: String,
    // Wasm can additionally run a case against the legacy server.
    #[serde(default, rename = "legacy")]
    _legacy: bool,
    initial: Vec<File>,
    actions: Vec<Action>,
    sync: Order,
    changes: u32,
    expected: Vec<Expected>,
}

impl Case {
    fn validate(&self) -> Result<()> {
        if self.actions.is_empty() {
            return Err("missing actions".into());
        }
        if self.actions.iter().any(|action| !action.valid_paths()) {
            return Err("empty action path".into());
        }
        let mut initial = HashSet::new();
        for file in &self.initial {
            if file.path.is_empty() || !initial.insert(&file.path) {
                return Err(format!("empty or duplicate initial path: {}", file.path).into());
            }
        }
        let mut expected = HashSet::new();
        for file in &self.expected {
            if file.path.is_empty() || !expected.insert(&file.path) {
                return Err(format!("empty or duplicate expected path: {}", file.path).into());
            }
            if let Some(from) = &file.from
                && !initial.remove(from)
            {
                return Err(format!("unknown or reused original: {from}").into());
            }
        }
        Ok(())
    }

    fn execute(&self) -> Result<()> {
        let mut world = World::pair()?;
        let initial: Vec<_> = self
            .initial
            .iter()
            .map(|f| (f.path.as_str(), f.content.bytes()))
            .collect();
        let original = world.seed(&initial)?;
        let before = world.cursor();
        let mut unconfirmed = HashSet::new();
        for (index, action) in self.actions.iter().enumerate() {
            action
                .apply(&mut world, &mut unconfirmed)
                .map_err(|e| format!("action {}: {e}", index + 1))?;
        }
        match self.sync {
            Order::AFirst => world.sync_in_order(0, 1)?,
            Order::BFirst => world.sync_in_order(1, 0)?,
            Order::Together => {
                world.converge()?;
            }
        }
        let expected: Vec<_> = self
            .expected
            .iter()
            .map(|f| (f.path.as_str(), f.content.bytes()))
            .collect();
        let ids = world.expect_files(&expected)?;
        for file in &self.expected {
            let id = &ids[&file.path];
            if let Some(from) = &file.from {
                if original.get(from) != Some(id) {
                    return Err(
                        format!("{} did not retain the identity of {from}", file.path).into(),
                    );
                }
            } else if original.values().any(|value| value == id) {
                return Err(format!("{} reused an original identity", file.path).into());
            }
        }
        let changes = world.cursor().checked_sub(before);
        if changes != Some(u64::from(self.changes)) {
            return Err(format!(
                "expected {} changes, cursor went from {before} to {}",
                self.changes,
                world.cursor()
            )
            .into());
        }
        world.expect_stable()?;
        Ok(())
    }
}

fn parse(input: &str) -> std::result::Result<Vec<Case>, String> {
    let cases: Vec<Case> = serde_json::from_str(input).map_err(|e| e.to_string())?;
    if cases.is_empty() {
        return Err("no shared scenarios".into());
    }
    let mut names = HashSet::new();
    for case in &cases {
        if case.name.trim().is_empty() || case.name == "all" || !names.insert(&case.name) {
            return Err(format!("invalid or duplicate scenario name: {}", case.name));
        }
        case.validate().map_err(|e| format!("{}: {e}", case.name))?;
    }
    Ok(cases)
}

pub(crate) fn run(name: &str) -> std::result::Result<(), String> {
    let cases = parse(CASES)?;
    if name != "all" && !cases.iter().any(|case| case.name == name) {
        return Err(format!("unknown shared scenario: {name}"));
    }
    for case in cases
        .into_iter()
        .filter(|case| name == "all" || case.name == name)
    {
        case.execute().map_err(|e| format!("{}: {e}", case.name))?;
        println!("Passed shared scenario {}", case.name);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shared_sync_scenarios() {
        run("all").unwrap();
        assert!(run("missing-scenario").is_err());
    }

    #[test]
    fn shared_cases_reject_ambiguous_or_malformed_data() {
        let case = json!({
            "name": "save",
            "initial": [{"path": "note.md", "content": "before"}],
            "actions": [{"op": "write", "device": "b", "path": "note.md", "content": [0, 255]}],
            "sync": "b-first", "changes": 1,
            "expected": [{"path": "note.md", "content": [0, 255], "from": "note.md"}],
        });
        assert!(parse(&json!([case]).to_string()).is_ok());
        assert!(parse("[]").is_err());
        assert!(parse(&json!([case, case]).to_string()).is_err());
        for (path, invalid) in [
            ("/name", json!("all")),
            ("/initial", json!([case["initial"][0], case["initial"][0]])),
            ("/initial/0/content", json!([256])),
            ("/actions", json!([])),
            ("/actions/0/op", json!("misspelled")),
            ("/actions/0/device", json!("c")),
            ("/actions/0/path", json!("")),
            (
                "/actions/0",
                json!({"op":"reopen","device":"a","unknown":true}),
            ),
            ("/expected/0/from", json!("missing")),
            ("/changes", json!(-1)),
            (
                "/expected",
                json!([case["expected"][0], case["expected"][0]]),
            ),
            (
                "/expected",
                json!([case["expected"][0], {"path":"other.md","content":"", "from":"note.md"}]),
            ),
        ] {
            let mut broken = case.clone();
            *broken.pointer_mut(path).unwrap() = invalid;
            assert!(parse(&json!([broken]).to_string()).is_err(), "{path}");
        }
    }

    #[test]
    fn shared_outcomes_distinguish_identical_bytes_and_duplicate_changes() {
        let mut case = parse(CASES)
            .unwrap()
            .into_iter()
            .find(|case| case.name == "reuse-moved-name")
            .unwrap();
        for file in &mut case.expected {
            file.from = (file.path == "note.md").then(|| "note.md".into());
        }
        assert!(case.execute().is_err());
        for file in &mut case.expected {
            file.from = (file.path == "archive/note.md").then(|| "note.md".into());
        }
        case.changes += 1;
        assert!(case.execute().is_err());
    }
}

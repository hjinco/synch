//! Execute the same user actions and check the same outcomes as Wasm integration.
use super::{Result, World};
use serde::Deserialize;
use std::{collections::HashSet, fs::OpenOptions, io::Write};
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
    WriteUnnoticed {
        device: Device,
        path: String,
        content: Content,
    },
    ManualSync {
        device: Device,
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
            Self::Write { path, .. }
            | Self::WriteUnnoticed { path, .. }
            | Self::Delete { path, .. } => !path.is_empty(),
            Self::Rename { from, to, .. } => !from.is_empty() && !to.is_empty(),
            Self::Reopen { .. } | Self::LoseCommitReply { .. } | Self::ManualSync { .. } => true,
        }
    }

    fn apply(
        &self,
        world: &mut World,
        order: &Order,
        unconfirmed: &mut HashSet<Device>,
    ) -> Result<()> {
        match self {
            Self::Write {
                device,
                path,
                content,
            } => {
                if matches!(order, Order::Automatic) {
                    return world.write_online(*device as usize, path, content.bytes());
                }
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
            Self::WriteUnnoticed {
                device,
                path,
                content,
            } => {
                world.write_unnoticed(*device as usize, path, content.bytes());
                Ok(())
            }
            Self::ManualSync { device } => world.manual_sync(*device as usize),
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
    Automatic,
}

impl Order {
    fn supports(&self, actions: &[Action]) -> bool {
        use Action::*;
        match self {
            // Rust drives the push timer after each save. Wasm may coalesce
            // rapid saves, so only one delivery can have a shared change count.
            Self::Automatic => match actions {
                [Write { .. } | WriteUnnoticed { .. }] => true,
                [WriteUnnoticed { device, .. }, ManualSync { device: target }] => device == target,
                _ => false,
            },
            _ => actions
                .iter()
                .all(|action| !matches!(action, WriteUnnoticed { .. } | ManualSync { .. })),
        }
    }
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
        if !self.sync.supports(&self.actions) {
            return Err("action sequence unsupported in this sync mode".into());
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
                .apply(&mut world, &self.sync, &mut unconfirmed)
                .map_err(|e| format!("action {}: {e}", index + 1))?;
        }
        match self.sync {
            Order::AFirst => world.sync_in_order(0, 1)?,
            Order::BFirst => world.sync_in_order(1, 0)?,
            Order::Together => {
                world.converge()?;
            }
            // Delivering watcher and socket events already drove the virtual
            // clock. A manual sync here could hide a missing notification.
            Order::Automatic => {}
        }
        let changes = world.cursor().checked_sub(before);
        if changes != Some(u64::from(self.changes)) {
            return Err(format!(
                "expected cursor increase of {}, cursor went from {before} to {}",
                self.changes,
                world.cursor()
            )
            .into());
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
        if let Some(path) = std::env::var_os("SYNCH_CASE_REPORT") {
            let record = serde_json::json!({"host": "rust", "name": case.name});
            OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .and_then(|mut file| writeln!(file, "{record}"))
                .map_err(|e| format!("{}: cannot write {path:?}: {e}", case.name))?;
        }
        println!("Passed shared scenario {}", case.name);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn named_case(name: &str) -> Case {
        parse(CASES)
            .unwrap()
            .into_iter()
            .find(|case| case.name == name)
            .unwrap()
    }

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
            ("/actions/0/op", json!("writeUnnoticed")),
            ("/actions/0", json!({"device": "a", "op": "manualSync"})),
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
        let mut automatic = case;
        automatic["sync"] = json!("automatic");
        automatic["actions"] = json!([{"op": "reopen", "device": "a"}]);
        assert!(parse(&json!([automatic]).to_string()).is_err());
    }

    #[test]
    fn automatic_cases_cannot_depend_on_debounce_or_repair_an_observed_edit() {
        let mut case = named_case("automatic-save");
        case.actions.push(Action::Write {
            device: Device::A,
            path: "note.md".into(),
            content: Content::Text("second edit".into()),
        });
        assert!(case.validate().is_err());
        case.actions[1] = Action::ManualSync { device: Device::A };
        assert!(case.validate().is_err());
        let mut recovery = named_case("recover-missed-save");
        recovery.actions[1] = Action::ManualSync { device: Device::B };
        assert!(recovery.validate().is_err());
    }

    #[test]
    fn automatic_sync_cannot_repair_a_missed_notification_during_verification() {
        let mut case = named_case("recover-missed-save");
        case.actions
            .retain(|a| !matches!(a, Action::ManualSync { .. }));
        case.validate().unwrap();
        assert!(
            case.execute()
                .unwrap_err()
                .to_string()
                .contains("expected cursor increase of 1, cursor went from 1 to 1")
        );
    }

    #[test]
    fn lost_reply_recovery_requires_the_latest_save_even_if_all_peers_agree() {
        let mut case = named_case("save-again-after-lost-reply");
        let note = case
            .expected
            .iter_mut()
            .find(|f| f.path == "note.md")
            .unwrap();
        note.content = Content::Text("first save".into());
        assert!(
            case.execute()
                .unwrap_err()
                .to_string()
                .contains("wrong file contents at note.md")
        );
    }

    #[test]
    fn shared_outcomes_distinguish_identical_bytes_and_duplicate_changes() {
        let mut case = named_case("reuse-moved-name");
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

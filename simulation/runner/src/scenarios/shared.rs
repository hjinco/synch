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
    C = 2,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Write {
        device: Device,
        path: String,
        content: Content,
    },
    WriteDuringCommit {
        device: Device,
        sender: Device,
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
    fn device(&self) -> Device {
        match *self {
            Self::Write { device, .. }
            | Self::WriteDuringCommit { device, .. }
            | Self::WriteUnnoticed { device, .. }
            | Self::ManualSync { device }
            | Self::Rename { device, .. }
            | Self::Delete { device, .. }
            | Self::Reopen { device }
            | Self::LoseCommitReply { device } => device,
        }
    }

    fn valid_paths(&self) -> bool {
        match self {
            Self::Write { path, .. }
            | Self::WriteDuringCommit { path, .. }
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
            }
            | Self::WriteDuringCommit {
                device,
                path,
                content,
                ..
            } => {
                if matches!(order, Order::Automatic) {
                    return world.write_online(*device as usize, path, content.bytes());
                }
                let result = if let Self::WriteDuringCommit { sender, .. } = self {
                    let save =
                        world.observe_write(*device as usize, path, content.bytes().to_vec());
                    world.during_commit(*sender as usize, save)?.map(drop)
                } else {
                    world.write(*device as usize, path, content.bytes())
                };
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

#[derive(Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "kebab-case")]
enum Order {
    AFirst,
    BFirst,
    Together,
    Automatic,
}

#[derive(Deserialize)]
struct Mode {
    counts: Vec<usize>,
    order: Option<[Device; 2]>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    devices: Vec<Device>,
    modes: std::collections::HashMap<Order, Mode>,
    offline: Vec<String>,
    together_only: Vec<String>,
    automatic: Vec<Vec<String>>,
}

static CONTRACT: std::sync::LazyLock<Contract> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../scenario-contract.json"))
        .expect("invalid scenario contract")
});

impl Action {
    fn op(&self) -> &'static str {
        match self {
            Self::Write { .. } => "write",
            Self::WriteDuringCommit { .. } => "writeDuringCommit",
            Self::WriteUnnoticed { .. } => "writeUnnoticed",
            Self::ManualSync { .. } => "manualSync",
            Self::Rename { .. } => "rename",
            Self::Delete { .. } => "delete",
            Self::Reopen { .. } => "reopen",
            Self::LoseCommitReply { .. } => "loseCommitReply",
        }
    }
}

impl Order {
    fn supports(&self, actions: &[Action]) -> bool {
        if matches!(self, Self::Automatic) {
            return CONTRACT.automatic.iter().any(|sequence| {
                sequence
                    .iter()
                    .map(String::as_str)
                    .eq(actions.iter().map(Action::op))
                    && actions.iter().all(|a| a.device() == actions[0].device())
            });
        }
        actions.iter().all(|action| {
            CONTRACT.offline.iter().any(|op| op == action.op())
                || (matches!(self, Self::Together)
                    && CONTRACT.together_only.iter().any(|op| op == action.op()))
        })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    name: String,
    // Wasm can additionally run a case against the legacy server.
    #[serde(default, rename = "legacy")]
    _legacy: bool,
    #[serde(default = "pair")]
    devices: usize,
    initial: Vec<File>,
    actions: Vec<Action>,
    sync: Order,
    changes: u32,
    expected: Vec<Expected>,
}

fn pair() -> usize {
    2
}

impl Case {
    fn validate(&self) -> Result<()> {
        if !CONTRACT.modes[&self.sync].counts.contains(&self.devices) {
            return Err("three devices require together mode; otherwise use two".into());
        }
        for action in &self.actions {
            if !CONTRACT.devices[..self.devices].contains(&action.device()) {
                return Err("unknown device".into());
            }
            if let Action::WriteDuringCommit { device, sender, .. } = action
                && (sender == device || !CONTRACT.devices[..self.devices].contains(sender))
            {
                return Err("commit requires a different sender in together mode".into());
            }
        }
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
        let mut world = World::new(self.devices, |ready| ready[0])?;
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
            Order::AFirst | Order::BFirst => {
                let [first, second] = CONTRACT.modes[&self.sync]
                    .order
                    .ok_or("missing sync order")?;
                world.sync_in_order(first as usize, second as usize)?;
            }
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
    fn commit_save_requires_an_active_peer_and_a_real_commit() {
        let mut case = named_case("save-during-peer-commit");
        case.devices = 2;
        assert!(case.validate().is_err());
        case.devices = 3;
        case.actions.remove(0);
        case.validate().unwrap();
        assert!(
            case.execute()
                .unwrap_err()
                .to_string()
                .contains("before Commit")
        );
        if let Action::WriteDuringCommit { sender, .. } = &mut case.actions[0] {
            *sender = Device::B;
        }
        assert!(case.validate().is_err());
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

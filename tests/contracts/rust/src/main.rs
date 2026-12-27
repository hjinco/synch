//! Execute the same user actions and check the same outcomes as Wasm integration.
mod actions;

use actions::Action;
use serde::Deserialize;
use std::{collections::HashSet, fs::OpenOptions, io::Write};
use sync_simulation_harness::{Fault, TransferEdit, World};
use sync_simulation_host::{Error, Result, Unresolved};

const CASES: &str = include_str!(concat!(env!("OUT_DIR"), "/scenarios.json"));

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
    #[serde(deserialize_with = "nonempty")]
    path: String,
    content: Content,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expected {
    #[serde(deserialize_with = "nonempty")]
    path: String,
    content: Content,
    from: Option<String>,
}

fn nonempty<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if value.is_empty() {
        return Err(serde::de::Error::custom("expected a nonempty string"));
    }
    Ok(value)
}

impl Action {
    fn apply(
        &self,
        world: &mut World,
        devices: &[String],
        order: &Order,
        unconfirmed: &mut HashSet<usize>,
    ) -> Result<()> {
        let peer = index(devices, self.device())?;
        match self {
            Self::Write { path, content, .. } | Self::WriteDuringCommit { path, content, .. } => {
                if matches!(order, Order::Automatic) {
                    return world.write_online(peer, path, content.bytes());
                }
                let result = if let Self::WriteDuringCommit { sender, .. } = self {
                    let save = world.observe_write(peer, path, content.bytes().to_vec());
                    world
                        .during_commit(index(devices, sender)?, save)?
                        .map(drop)
                } else {
                    world.write(peer, path, content.bytes())
                };
                // The disk write succeeded. A watcher may have to wait for the
                // original receipt before it can queue the next revision.
                if unconfirmed.contains(&peer)
                    && matches!(result, Err(Error::Unresolved(Unresolved::Revision)))
                    && world.files(peer).get(path).map(Vec::as_slice) == Some(content.bytes())
                {
                    return Ok(());
                }
                result
            }
            Self::WriteUnnoticed { path, content, .. } => {
                world.write_unnoticed(peer, path, content.bytes());
                Ok(())
            }
            Self::ManualSync { .. } => world.manual_sync(peer),
            Self::Rename { from, to, .. } => world.rename(peer, from, to),
            Self::Delete { path, .. } => world.delete(peer, path),
            Self::Reopen { .. } => world.reopen(peer),
            Self::Publish { .. } => world.sync_once(peer),
            Self::RenameDuringTransfer {
                transfer, from, to, ..
            } => world.during_transfer(peer, *transfer, TransferEdit::Rename(from, to)),
            Self::DeleteDuringTransfer { transfer, path, .. } => {
                world.during_transfer(peer, *transfer, TransferEdit::Delete(path))
            }
            Self::ReopenDuringTransfer { transfer, .. } => {
                world.during_transfer(peer, *transfer, TransferEdit::Reopen)
            }
            Self::LoseCommitReply { .. } => {
                let before = world.cursor();
                world.interrupt(peer, Fault::AfterCommit)?;
                if world.cursor() <= before {
                    return Err("lost reply did not follow an accepted change".into());
                }
                unconfirmed.insert(peer);
                Ok(())
            }
        }
    }
}

fn index(devices: &[String], name: &str) -> Result<usize> {
    devices
        .iter()
        .position(|id| id == name)
        .ok_or_else(|| format!("unknown device {name}").into())
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Sync {
    Mode(String),
    Sequence(Vec<String>),
}

#[derive(Debug, PartialEq)]
enum Order {
    Serial(Vec<usize>),
    Together,
    Automatic,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    shorthand: String,
    first: std::collections::HashMap<String, String>,
    offline: Vec<String>,
    together_only: Vec<String>,
    automatic: Vec<Vec<String>>,
}

static CONTRACT: std::sync::LazyLock<Contract> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("../../schema/scenario-contract.json"))
        .expect("invalid scenario contract")
});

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
    #[serde(default = "pair", deserialize_with = "devices")]
    devices: Vec<String>,
    initial: Vec<File>,
    actions: Vec<Action>,
    sync: Sync,
    changes: u32,
    expected: Vec<Expected>,
}

fn pair() -> Vec<String> {
    vec!["a".into(), "b".into()]
}

fn devices<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Vec<String>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Devices {
        Count(usize),
        Names(Vec<String>),
    }
    match Devices::deserialize(deserializer)? {
        Devices::Names(names) => Ok(names),
        Devices::Count(n) if n <= CONTRACT.shorthand.len() => Ok(CONTRACT
            .shorthand
            .chars()
            .take(n)
            .map(|c| c.to_string())
            .collect()),
        Devices::Count(_) => Err(serde::de::Error::custom(
            "supply explicit device names beyond the alphabet",
        )),
    }
}

impl Case {
    fn order(&self) -> Result<Order> {
        let count = self.devices.len();
        if count < 2
            || self.devices.iter().any(|id| id.trim().is_empty())
            || self.devices.iter().collect::<HashSet<_>>().len() != count
        {
            return Err("expected at least two distinct nonempty devices".into());
        }
        match &self.sync {
            Sync::Mode(mode) if mode == "together" => Ok(Order::Together),
            Sync::Mode(mode) if mode == "automatic" => Ok(Order::Automatic),
            Sync::Mode(mode) => {
                let first = CONTRACT.first.get(mode).ok_or("unknown sync mode")?;
                let first = index(&self.devices, first)?;
                let mut order: Vec<_> = (0..count).collect();
                order[..=first].rotate_right(1);
                Ok(Order::Serial(order))
            }
            Sync::Sequence(names) => {
                if names.len() != count || names.iter().collect::<HashSet<_>>().len() != count {
                    return Err("sync order must include every device exactly once".into());
                }
                names
                    .iter()
                    .map(|name| index(&self.devices, name))
                    .collect::<Result<_>>()
                    .map(Order::Serial)
            }
        }
    }

    fn validate(&self) -> Result<()> {
        let order = self.order()?;
        for action in &self.actions {
            index(&self.devices, action.device())?;
            if let Action::WriteDuringCommit { device, sender, .. } = action {
                index(&self.devices, sender)?;
                if sender == device {
                    return Err("commit requires a different sender".into());
                }
            }
        }
        if self.actions.is_empty() {
            return Err("missing actions".into());
        }
        if !order.supports(&self.actions) {
            return Err("action sequence unsupported in this sync mode".into());
        }
        let mut initial = HashSet::new();
        for file in &self.initial {
            if !initial.insert(&file.path) {
                return Err(format!("duplicate initial path: {}", file.path).into());
            }
        }
        let mut expected = HashSet::new();
        for file in &self.expected {
            if !expected.insert(&file.path) {
                return Err(format!("duplicate expected path: {}", file.path).into());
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
        let order = self.order()?;
        let mut world = World::new(self.devices.len(), |ready| ready[0])?;
        let initial: Vec<_> = self
            .initial
            .iter()
            .map(|f| (f.path.as_str(), f.content.bytes()))
            .collect();
        let original = world.seed(&initial)?;
        if matches!(order, Order::Automatic) {
            world.start_watching()?;
        }
        let before = world.cursor();
        let mut unconfirmed = HashSet::new();
        for (index, action) in self.actions.iter().enumerate() {
            action
                .apply(&mut world, &self.devices, &order, &mut unconfirmed)
                .map_err(|e| format!("action {}: {e}", index + 1))?;
        }
        match order {
            Order::Serial(indices) => world.sync_sequence(&indices)?,
            Order::Together => world.sync_together()?,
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
            .map(|file| (file.path.as_str(), file.content.bytes()))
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

fn main() -> std::result::Result<(), String> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [flag, name] if flag == "--case" => run(name),
        _ => Err("Usage: sync-contracts --case <name|all>".into()),
    }
}

fn run(name: &str) -> std::result::Result<(), String> {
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
    }

    #[test]
    fn rejects_an_unknown_shared_scenario() {
        assert!(run("missing-scenario").is_err());
    }

    #[test]
    fn strict_fields_for_every_shared_action() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(CASES).unwrap();
        let mut checked = HashSet::new();
        for example in cases.iter().flat_map(|s| s["actions"].as_array().unwrap()) {
            // Each operation has one field schema, regardless of how often scenarios use it.
            if !checked.insert(example["op"].as_str().unwrap()) {
                continue;
            }
            let mut extra = example.clone();
            extra["typo"] = json!(true);
            assert!(
                serde_json::from_value::<Action>(extra).is_err(),
                "{example}"
            );
            for key in example.as_object().unwrap().keys() {
                let mut missing = example.clone();
                missing.as_object_mut().unwrap().remove(key);
                assert!(
                    serde_json::from_value::<Action>(missing).is_err(),
                    "{key} in {example}"
                );
            }
        }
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
            ("/actions/0/device", json!({"a":null})),
            ("/actions/0/content", json!([-1])),
            ("/actions/0/content", json!([0.5])),
            ("/actions/0/path", json!("")),
            ("/actions/0/op", json!("writeUnnoticed")),
            ("/actions/0", json!({"device": "a", "op": "manualSync"})),
            (
                "/actions/0",
                json!({"device":"a", "op":"reopenDuringTransfer", "transfer":"commit"}),
            ),
            (
                "/actions/0",
                json!({"device":"a", "op":"reopenDuringTransfer", "transfer":{"upload":null}}),
            ),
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
    fn device_lists_and_orders_are_checked_before_sync() {
        let mut sample = named_case("four-ordered-editors");
        assert_eq!(sample.order().unwrap(), Order::Serial(vec![3, 2, 0, 1]));
        sample.sync = Sync::Sequence(sample.devices.clone());
        // The laptop deletes before the phone edits. The two orders are observably different.
        assert!(
            sample
                .execute()
                .unwrap_err()
                .to_string()
                .contains("expected cursor increase of 3, cursor went from 1 to 5")
        );
    }

    #[test]
    fn invalid_rosters_and_orders_never_start_a_sync() {
        let mut case = json!({
            "name": "reopen", "initial": [], "expected": [], "changes": 0,
            "sync": "b-first", "actions": [{"op": "reopen", "device": "b"}]
        });
        for devices in [
            json!(1),
            json!(27),
            json!(["a"]),
            json!(["a", "b", "b"]),
            json!(["a", "b", " "]),
            json!(["a", "c"]),
        ] {
            case["devices"] = devices;
            assert!(parse(&json!([case]).to_string()).is_err());
        }
        case["devices"] = json!(2);
        for sync in [
            json!([]),
            json!(["a"]),
            json!(["a", "a"]),
            json!(["a", "b", "c"]),
            json!(["a", "c"]),
            json!({"together": null}),
        ] {
            case["sync"] = sync;
            assert!(parse(&json!([case]).to_string()).is_err());
        }
        case["devices"] = json!(4);
        case["sync"] = json!("b-first");
        assert_eq!(
            parse(&json!([case]).to_string()).unwrap()[0]
                .order()
                .unwrap(),
            Order::Serial(vec![1, 0, 2, 3])
        );
        let names: Vec<_> = (0..40).map(|i| format!("peer-{i}")).collect();
        case["devices"] = json!(names);
        case["sync"] = json!(names.iter().rev().collect::<Vec<_>>());
        case["actions"][0]["device"] = json!("peer-39");
        assert_eq!(
            parse(&json!([case]).to_string()).unwrap()[0]
                .order()
                .unwrap(),
            Order::Serial((0..40).rev().collect())
        );
    }

    #[test]
    fn commit_save_requires_an_active_peer_and_a_real_commit() {
        let mut case = named_case("save-during-peer-commit");
        case.devices.pop();
        assert!(case.validate().is_err());
        case.devices.push("c".into());
        case.actions.remove(0);
        case.validate().unwrap();
        assert!(
            case.execute()
                .unwrap_err()
                .to_string()
                .contains("before Commit")
        );
        if let Action::WriteDuringCommit { sender, .. } = &mut case.actions[0] {
            *sender = "b".into();
        }
        assert!(case.validate().is_err());
    }

    #[test]
    fn automatic_cases_cannot_depend_on_debounce_or_repair_an_observed_edit() {
        let mut case = named_case("automatic-save");
        case.actions.push(Action::Write {
            device: "a".into(),
            path: "note.md".into(),
            content: Content::Text("second edit".into()),
        });
        assert!(case.validate().is_err());
        case.actions[1] = Action::ManualSync { device: "a".into() };
        assert!(case.validate().is_err());
        let mut recovery = named_case("recover-missed-save");
        recovery.actions[1] = Action::ManualSync { device: "b".into() };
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

//! Shared declarative recipes. A scenario defines actions and expectations
//! independently of the remote, policy, clock and environment.
mod foreground;
use crate::{Result, digest};
pub use foreground::InitialEdit;
use serde::Deserialize;
use std::{collections::BTreeMap, sync::LazyLock};

#[derive(Clone, Copy, PartialEq, Eq, Ord, PartialOrd, Debug, Deserialize, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Workload {
    Reopen,
    InitialScan,
    InitialPull,
    SharedPull,
    InitialPush,
    SinglePush,
    SinglePull,
    Priority,
    AttachmentSave,
    AttachmentPull,
    Offline,
    Move,
    Resume,
    InitialEdit,
    WatchCreate,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, serde::Serialize)]
pub struct Entry {
    pub path: String,
    pub size: usize,
    pub seed: usize,
}

impl Entry {
    // The same deterministic plaintext as fixtures.ts. Real encryption uses
    // a fresh ephemeral vault key and the production nonce source.
    pub fn bytes(&self, edited: bool) -> Vec<u8> {
        if self.path.ends_with(".bin") {
            let mut bytes = vec![37; self.size];
            if self.path == "blocks.bin" {
                const PAGE_BYTES: usize = 64 * 1024;
                let (pages, _) = bytes.as_chunks_mut::<PAGE_BYTES>();
                for (index, page) in pages.iter_mut().enumerate() {
                    page[..4].copy_from_slice(&((index * PAGE_BYTES) as u32).to_le_bytes());
                }
            }
            return bytes;
        }
        let mut bytes = format!("# Note {}\n", self.seed).into_bytes();
        bytes.resize(self.size, if edited { b'y' } else { b'x' });
        bytes
    }
    pub fn moved(&self) -> String {
        format!(
            "moved/{}",
            self.path.strip_prefix("source/").unwrap_or(&self.path)
        )
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog {
    pub version: u8,
    pub note_bytes: usize,
    pub attachment_bytes: usize,
    pub datasets: BTreeMap<String, Dataset>,
    pub workloads: BTreeMap<Workload, Recipe>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Dataset {
    pub fixture: String,
    pub notes: usize,
    pub attachments: usize,
    pub attachment_bytes: Option<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Setup {
    Populate,
    Checkpoint,
    Queue,
    Seed,
    LocalEdit,
    RemoteEdit,
    Move,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    Scan,
    Push,
    Pull,
    PullWithEdit,
    Observe,
    PriorityPush,
    Rename,
    Interrupt,
    Restart,
    WatchCreate,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Expected {
    Pending,
    Clean,
    Modified,
    Moved,
    Foreground,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Role {
    Source,
    Client,
    Receiver,
    Peer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Trigger {
    OneThird,
    Spread,
    FirstNote,
    FirstUpload,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Client {
    Simulation,
    NodeWasm,
    RustNative,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Recipe {
    pub operation: String,
    pub clients: Vec<Client>,
    pub devices: Vec<Role>,
    pub setup: Setup,
    pub measure: Vec<Action>,
    pub expect: Expected,
    pub trigger: Option<Trigger>,
    #[serde(default)]
    pub saves: usize,
    /// Fixed prefix of edited entries. Bulk transfers use the whole dataset.
    pub changed: Option<usize>,
}

pub static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    let catalog: Catalog = serde_json::from_str(include_str!("../../scenarios/catalog.json"))
        .expect("invalid shared scenarios");
    assert_eq!(catalog.version, 1);
    catalog
});

impl Workload {
    pub fn recipe(self) -> &'static Recipe {
        &CATALOG.workloads[&self]
    }

    pub fn changes(self, count: usize) -> usize {
        self.recipe().changed.unwrap_or(count)
    }

    pub fn uploads(self) -> bool {
        self.recipe().devices.contains(&Role::Receiver)
    }

    pub fn entries(self, dataset: &str) -> Result<Vec<Entry>> {
        let data = CATALOG
            .datasets
            .get(dataset)
            .ok_or("Unknown scenario dataset")?;
        let mut entries = Vec::with_capacity(data.notes + data.attachments);
        let mixed = data.attachments > 0 && data.notes > 0;
        if data.attachments > 0 {
            let path = if data.attachment_bytes.is_some() {
                "blocks.bin"
            } else if mixed {
                "000-attachment.bin"
            } else {
                "attachment.bin"
            };
            entries.push(Entry {
                path: path.into(),
                seed: 0,
                size: data.attachment_bytes.unwrap_or(CATALOG.attachment_bytes),
            });
        }
        for seed in 0..data.notes {
            let mut path = if mixed {
                format!("notes/{seed:04}.md")
            } else {
                format!("notes/{}/note-{seed}.md", seed / 100)
            };
            if self.recipe().setup == Setup::Move && seed < self.changes(data.notes) {
                path = format!("source/{path}");
            }
            entries.push(Entry {
                path,
                seed,
                size: CATALOG.note_bytes,
            });
        }
        self.validate(&entries)?;
        Ok(entries)
    }

    pub fn validate(self, entries: &[Entry]) -> Result<()> {
        let recipe = self.recipe();
        if !recipe.clients.contains(&Client::Simulation) {
            return Err("Unsupported simulation action".into());
        }
        if entries.is_empty()
            || self.changes(entries.len()) > entries.len()
            || (matches!(recipe.trigger, Some(Trigger::OneThird | Trigger::Spread))
                && entries.len() < 100)
            || (recipe.trigger == Some(Trigger::FirstUpload)
                && (entries.len() != 2
                    || entries[0].path != "blocks.bin"
                    || !entries[1].path.ends_with(".md")))
            || (recipe.expect == Expected::Foreground && entries.len() < 2)
            || (matches!(
                recipe.expect,
                Expected::Modified | Expected::Moved | Expected::Foreground
            ) && entries.iter().any(|e| !e.path.ends_with(".md")))
        {
            return Err("Invalid simulation parameters".into());
        }
        Ok(())
    }

    /// Only the requested recipe and the chosen foreground target enter
    /// the oracle. Never derive expected bytes from the observed vault.
    pub fn expected(
        self,
        entries: &[Entry],
        target: Option<usize>,
    ) -> Result<BTreeMap<String, String>> {
        let expected = self.recipe().expect;
        let changed = self.changes(entries.len());
        if (expected == Expected::Foreground) != target.is_some()
            || target.is_some_and(|i| i >= entries.len())
        {
            return Err("Unexpected or missing foreground edit".into());
        }
        let mut files = BTreeMap::new();
        for (i, entry) in entries.iter().enumerate() {
            let path = if i < changed && expected == Expected::Moved {
                entry.moved()
            } else {
                entry.path.clone()
            };
            let edited = (i < changed && expected == Expected::Modified) || target == Some(i);
            if files.insert(path, digest(&entry.bytes(edited))).is_some() {
                return Err("Duplicate expected path".into());
            }
        }
        Ok(files)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_catalog_defines_explicit_clients_actions_devices_and_oracles() {
        assert_eq!(CATALOG.workloads.len(), 15);
        for (work, recipe) in &CATALOG.workloads {
            assert!(recipe.devices.contains(&Role::Client));
            assert!(!recipe.measure.is_empty() && !recipe.clients.is_empty());
            assert_eq!(
                recipe.saves != 0,
                matches!(recipe.trigger, Some(Trigger::Spread | Trigger::FirstUpload))
            );
            if *work == Workload::AttachmentSave {
                assert!(work.entries("blocks").is_err());
                assert!(work.entries("notes-1k").is_err());
                assert_eq!(work.entries("blocks-note").unwrap().len(), 2);
                continue;
            }
            if recipe.clients.contains(&Client::Simulation) {
                let entries = work.entries("notes-1k").unwrap();
                let target = (recipe.expect == Expected::Foreground).then_some(3);
                let expected = work.expected(&entries, target).unwrap();
                assert_eq!(expected.len(), 1000);
                if target.is_some() {
                    assert!(work.expected(&entries, None).is_err());
                    assert_eq!(expected[&entries[3].path], digest(&entries[3].bytes(true)));
                    assert_eq!(expected[&entries[4].path], digest(&entries[4].bytes(false)));
                }
            }
        }
        assert!(Workload::WatchCreate.entries("notes-10").is_err());
        assert!(Workload::InitialEdit.entries("attachments").is_err());
        assert!(Workload::Move.entries("notes-10").is_err());
    }
}

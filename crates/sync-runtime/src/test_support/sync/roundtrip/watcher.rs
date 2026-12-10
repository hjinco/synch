//! Each notification reads its own path after the coordinator admits it.
use super::*;
use crate::{
    local::{
        Paths,
        events::{self, Change, Events, Observer},
    },
    mutation::{self, Writer},
};

struct Watch<'a> {
    disk: &'a Disk,
    path: &'a str,
}

impl Writer for Watch<'_> {
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn uuid(&self) -> Result<String> {
        self.disk.uuid()
    }
    fn now(&self) -> f64 {
        self.disk.now()
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: mutation::Context<'_>,
    ) -> Result<String> {
        self.disk.encrypt(path, hash, context).await
    }
}
impl Paths for Watch<'_> {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Paths::same(&self.disk, a, b).await
    }
    async fn decrypt(&self, p: &mutation::Pending) -> Result<String> {
        self.disk.decrypt(p).await
    }
}
impl Events for Watch<'_> {
    async fn query<T: serde::de::DeserializeOwned>(&self, q: Query) -> Result<T> {
        self.disk.query(q).await
    }
    async fn commit(&self, op: Op) -> Result<()> {
        self.disk.event_commit.wait().await;
        self.disk.commit(op).await
    }
}
impl Observer for Watch<'_> {
    type FileRead = ();
    async fn reserve(&self) -> Result<()> {
        Ok(())
    }
    async fn read_file(&self, _: &()) -> Result<events::Content> {
        Ok(events::Content {
            hash: disk::hash(&self.disk.writer.files.borrow()[self.path]),
            stat: self.disk.stat_for(self.path),
        })
    }
}
impl Device {
    pub(crate) async fn notify(&self, path: &str, change: Change) {
        let disk = self.disk();
        events::observe(
            self.engine.coordinator().unwrap(),
            Owners(self.vault.as_ref()),
            Watch { disk, path },
            path.into(),
            change,
            false,
            &disk.gate,
        )
        .await
        .unwrap();
    }
}

#[test]
fn delete_waits_for_rename_to_assign_the_destination_owner() {
    async {
        let (a, b) = pair();
        a.edit("note.md", "base").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = b.entry_id("note.md").await;
        b.disk().writer.files.borrow_mut().remove("note.md");
        b.disk().put("renamed.md", "base");
        b.disk().event_commit.close();
        let mut rename = Box::pin(b.notify(
            "renamed.md",
            Change::Rename {
                old_path: "note.md".into(),
                from_included: true,
                has_file: true,
            },
        ));
        assert!(rename.as_mut().now_or_never().is_none());
        b.disk().writer.files.borrow_mut().remove("renamed.md");
        let mut delete = Box::pin(b.notify("renamed.md", Change::Delete));
        assert!(delete.as_mut().now_or_never().is_none());
        b.disk().event_commit.open();
        rename.await;
        delete.await;
        let state = b.disk().state(&id);
        assert_eq!(state["local"]["deleted"], true);
        assert!(state["local"]["path"].is_null());
        assert_eq!(state["dirty"]["op"], "delete");
        assert_eq!(state["dirty"]["baseRevision"], 1);
        let pending: mutation::Pending = serde_json::from_value(state["dirty"].clone()).unwrap();
        assert_eq!(b.disk().decrypt(&pending).await.unwrap(), "renamed.md");
        assert_eq!(b.vault.mutations().await.unwrap().len(), 1);
    }
    .now_or_never()
    .unwrap()
}

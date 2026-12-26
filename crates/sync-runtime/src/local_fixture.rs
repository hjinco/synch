use crate::{execution::mutation::Writer, local::Paths};
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use sync_content::{Context, Operation};
use sync_vault_store::{Pending, Row, Update};

pub type Result<T> = std::result::Result<T, &'static str>;

pub fn row(id: &str, path: &str, revision: Option<u64>) -> Row {
    Row {
        entry_id: id.into(),
        path: Some(path.into()),
        revision,
        hash: Some("same".into()),
        blob_id: Some(format!("blob-{id}")),
        updated_at: 3.,
        local_mtime: Some(10.25),
        local_size: Some(5.),
        ..Default::default()
    }
}
pub fn pending(op: Operation, path: &str) -> Pending {
    Pending {
        v3: None,
        entry_id: "a".into(),
        op,
        base_revision: 2,
        hash: (op == Operation::Upsert).then(|| "edit".into()),
        blob_id: None,
        encrypted_metadata: path.into(),
    }
}

#[derive(Default)]
pub struct Log {
    pub calls: RefCell<Vec<String>>,
    pub updates: RefCell<Vec<Value>>,
    pub seals: RefCell<Vec<Value>>,
    pub fail: Cell<bool>,
    next: Cell<usize>,
}
impl Log {
    pub fn call(&self, s: &str) {
        self.calls.borrow_mut().push(s.into())
    }
    pub fn save(&self, update: &Update) {
        self.updates
            .borrow_mut()
            .push(serde_json::to_value(update).unwrap())
    }
}
pub trait Logged {
    fn log(&self) -> &Log;
}
impl Logged for Log {
    fn log(&self) -> &Log {
        self
    }
}

impl<T: Logged> Writer for T {
    type Error = &'static str;
    fn invalid(_: &str) -> Self::Error {
        "invalid"
    }
    fn now(&self) -> f64 {
        100.
    }
    fn uuid(&self) -> Result<String> {
        let n = self.log().next.get() + 1;
        self.log().next.set(n);
        Ok(format!("id-{n}"))
    }
    async fn seal_draft(
        &self,
        _: sync_content::v3::Revision,
        _: &sync_content::v3::Metadata,
    ) -> Result<String> {
        Ok("sealed-v3".into())
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String> {
        if self.log().fail.get() {
            return Err("locked");
        }
        self.log()
            .seals
            .borrow_mut()
            .push(json!([path, hash, context]));
        Ok("sealed".into())
    }
}
impl<T: Logged> Paths for T {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(a.eq_ignore_ascii_case(b))
    }
    async fn decrypt(&self, p: &Pending) -> Result<String> {
        Ok(p.encrypted_metadata.clone())
    }
}

pub struct EmptyOwners;
impl crate::execution::coordinator::Store for EmptyOwners {
    type Error = &'static str;
    async fn owner(&self, _: &str) -> Result<Option<String>> {
        Ok(None)
    }
    async fn path(&self, _: &str) -> Result<Option<String>> {
        Ok(None)
    }
    fn stale(&self) -> Self::Error {
        "stale"
    }
    fn changed(&self, error: &Self::Error) -> bool {
        *error == "stale"
    }
}

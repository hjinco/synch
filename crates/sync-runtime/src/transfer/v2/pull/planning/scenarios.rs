use super::*;
use futures_util::FutureExt;

type Result<T> = std::result::Result<T, String>;

// One local row and one incoming revision. No query decoder, socket or writes.
struct Local {
    row: Row,
    dirty: bool,
    alias: bool,
}

impl PathFilter for Local {
    type Error = String;
    async fn excluded(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
}
impl Lookup for Local {
    fn invalid(message: &str) -> String {
        message.into()
    }
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>> {
        Ok(vec![None; ids.len()])
    }
}
impl ReadStore for Local {
    async fn entry(&self, id: &str) -> Result<Option<Row>> {
        Ok((id == self.row.entry_id).then(|| self.row.clone()))
    }
    async fn owner(&self, path: &str) -> Result<Option<Row>> {
        Ok((self.row.path.as_deref() == Some(path)).then(|| self.row.clone()))
    }
    async fn remote(&self, _: &str) -> Result<Option<Row>> {
        Ok(None)
    }
    async fn stored(&self, _: &str) -> Result<Option<StoredEntry>> {
        Ok(None)
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>> {
        Ok((self.dirty && id == self.row.entry_id).then(|| Pending {
            created_at: None,
            entry_id: id.into(),
            mutation_id: "m".into(),
            op: sync_content::Operation::Upsert,
            base_revision: self.row.revision.unwrap(),
            blob_id: None,
            encrypted_metadata: String::new(),
        }))
    }
}
impl Planning for Local {
    fn rollback(&self, _: Rollback<'_>) -> Result<()> {
        Err("rollback".into())
    }
    async fn hidden(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    fn allowed(&self, _: &str, _: bool) -> Result<bool> {
        Ok(true)
    }
    fn managed(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn same(&self, _: &str, _: &str) -> Result<bool> {
        Ok(self.alias)
    }
    async fn pending_metadata(&self, _: &Pending) -> Result<Metadata> {
        Ok(Metadata {
            path: self.row.path.clone().unwrap(),
            hash: self.row.hash.clone(),
        })
    }
    async fn exists(&self, path: &str) -> Result<bool> {
        Ok(self.row.path.as_deref() == Some(path) || self.alias)
    }
    fn local_time(&self) -> Result<sync_rules::LocalTime> {
        Err("unexpected conflict copy".into())
    }
}

impl Local {
    fn plan(&self) -> Result<Plan> {
        let item = Entry {
            state: State {
                entry_id: "remote".into(),
                revision: 2,
                updated_seq: 2,
                updated_at: 0.,
                deleted: false,
                blob_id: Some("blob".into()),
                blob_size: None,
                encrypted_metadata: String::new(),
            },
            metadata: Metadata {
                path: "note.md".into(),
                hash: Some("hash".into()),
            },
            context_only: false,
        };
        let service = PullService::new(
            Default::default(),
            self,
            Options::new(true, false, None, None),
        );
        let (mut batches, deferred) = service
            .plan(
                &mut DeferredFiles::default(),
                &[item],
                true,
                &HashSet::new(),
            )
            .now_or_never()
            .unwrap()?;
        assert!(deferred.is_empty());
        assert_eq!(batches.len(), 1);
        assert_eq!(batches[0].plans.len(), 1);
        Ok(batches[0].plans.remove(0))
    }
}

#[test]
fn adopts_a_new_local_owner_even_when_its_contents_differ() {
    let local = Local {
        row: Row {
            entry_id: "local".into(),
            path: Some("note.md".into()),
            revision: Some(0),
            hash: Some("edited".into()),
            ..Row::default()
        },
        dirty: true,
        alias: false,
    };
    let plan = local.plan().unwrap();
    let adoption = plan.placement.adopted().unwrap();
    assert_eq!(adoption.entry.entry_id, "local");
    assert!(!adoption.hash_matches);
}

#[test]
fn moves_clean_files_but_preserves_edits_and_recognizes_aliases() {
    let mut local = Local {
        row: Row {
            entry_id: "remote".into(),
            path: Some("Note.md".into()),
            revision: Some(1),
            ..Row::default()
        },
        dirty: false,
        alias: false,
    };
    assert_eq!(
        local.plan().unwrap().placement.movement(),
        Some(Move::Rename)
    );
    local.dirty = true;
    assert_eq!(local.plan().unwrap().placement.movement(), None);
    local.alias = true;
    assert_eq!(
        local.plan().unwrap().placement.movement(),
        Some(Move::Alias)
    );
    local.row.revision = Some(3);
    assert_eq!(local.plan().unwrap_err(), "rollback");
}

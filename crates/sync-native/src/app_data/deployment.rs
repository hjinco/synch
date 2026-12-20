use super::{AppData, check_version};
use crate::{Error, Result};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use sync_runtime::realtime::DeploymentState;

fn deployment_url(base: &str) -> Result<reqwest::Url> {
    let url =
        reqwest::Url::parse(base).map_err(|_| Error::Local("Invalid deployment URL".into()))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(Error::Local("Invalid deployment URL".into()));
    }
    Ok(url)
}

fn read_protocol(db: &Connection, key: &str) -> Result<DeploymentState> {
    let prior: Option<String> = db
        .query_row(
            "SELECT protocol FROM deployments WHERE server=?",
            [key],
            |row| row.get(0),
        )
        .optional()?;
    Ok(match prior.as_deref() {
        None => DeploymentState::Unknown,
        Some("v2") => DeploymentState::V2,
        Some("v3") => DeploymentState::V3,
        Some(_) => return Err(Error::Local("Invalid sync deployment record".into())),
    })
}

impl AppData {
    pub(crate) fn local_deployment(
        &self,
        base: &str,
    ) -> Result<(sync_runtime::realtime::Deployment, DeploymentState)> {
        let url = deployment_url(base)?;
        let deployment = sync_runtime::realtime::Deployment::from_hostname(url.host_str());
        let db =
            Connection::open_with_flags(self.registry_path()?, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        check_version(&db, 1)?;
        // Registries created before the first rollout handshake have no table.
        let exists: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='deployments')",
            [],
            |row| row.get(0),
        )?;
        let stored = if exists {
            read_protocol(&db, url.as_str().trim_end_matches('/'))?
        } else {
            DeploymentState::Unknown
        };
        Ok((deployment, stored))
    }

    pub(crate) fn confirm_deployment(
        &self,
        base: &str,
        observed: DeploymentState,
    ) -> Result<DeploymentState> {
        let url = deployment_url(base)?;
        let key = url.as_str().trim_end_matches('/');
        // The registry is shared by all vaults and survives credential removal.
        // A missing registry for a registered vault is a local storage error.
        let mut db =
            Connection::open_with_flags(self.registry_path()?, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.pragma_update(None, "synchronous", "FULL")?;
        let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        check_version(&tx, 1)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS deployments(
            server TEXT PRIMARY KEY NOT NULL, protocol TEXT NOT NULL)",
        )?;
        let stored = read_protocol(&tx, key)?;
        let confirmed = observed.merge(stored);
        if confirmed != stored {
            let protocol = match confirmed {
                DeploymentState::V3 => "v3",
                DeploymentState::V2 => "v2",
                DeploymentState::Unknown => unreachable!("a merge cannot lose a known protocol"),
            };
            tx.execute(
                "INSERT INTO deployments(server,protocol) VALUES(?,?)
                ON CONFLICT(server) DO UPDATE SET protocol=excluded.protocol",
                params![key, protocol],
            )?;
        }
        tx.commit()?;
        Ok(confirmed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn deployment_history_survives_reopening_the_registry_and_is_shared_across_vaults() -> Result<()>
    {
        use DeploymentState::*;
        let root = tempfile::tempdir()?;
        let home = root.path().join("data");
        let base = "https://sync.example.org/team";
        let server = |name: &str| -> Result<AppData> {
            let path = root.path().join(name);
            fs::create_dir(&path)?;
            let (_, store) = AppData::at(&home)?.connect(&path, base, name)?;
            Ok(store.app_data().clone())
        };
        let first = server("first")?;
        assert_eq!(first.local_deployment(base)?.1, Unknown);
        assert_eq!(first.confirm_deployment(base, V2)?, V2);
        let second = server("second")?;
        assert_eq!(second.local_deployment(base)?.1, V2);
        assert_eq!(
            second.confirm_deployment("https://SYNC.example.org:443/team///", V3)?,
            V3
        );
        assert_eq!(first.confirm_deployment(base, V2)?, V3);
        assert_eq!(AppData::at(&home)?.local_deployment(base)?.1, V3);
        for other in [
            "https://sync.example.org/other",
            "http://sync.example.org/team",
            "https://sync.example.org:8443/team",
        ] {
            assert_eq!(second.confirm_deployment(other, V2)?, V2);
        }
        for invalid in [
            "https://user@example.org",
            "https://example.org/?token=x",
            "https://example.org/#x",
        ] {
            assert!(first.confirm_deployment(invalid, V3).is_err());
        }
        let db = Connection::open(first.registry_path()?)?;
        db.execute(
            "UPDATE deployments SET protocol='invalid' WHERE server=?",
            [base],
        )?;
        assert!(first.local_deployment(base).is_err());
        assert!(first.confirm_deployment(base, V2).is_err());
        Ok(())
    }
}

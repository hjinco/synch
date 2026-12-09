//! Bind a local store to one remote vault before starting sync.
use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub local_vault_id: String,
    pub remote_vault_id: String,
    pub last_pulled_cursor: u64,
}

#[allow(async_fn_in_trait)]
pub trait Store {
    type Error;
    fn invalid(message: &str) -> Self::Error;
    async fn read(&self) -> Result<Option<Connection>, Self::Error>;
    async fn local_id(&self) -> Result<String, Self::Error>;
    async fn write(&self, connection: &Connection) -> Result<(), Self::Error>;
}

pub fn connect<S: Store>(
    coordinator: &crate::coordinator::Coordinator,
    store: S,
    remote: String,
) -> impl Future<Output = Result<String, S::Error>> + use<S> {
    let binding = coordinator.binding();
    async move {
        let _guard = binding.await;
        bind(&store, &remote).await
    }
}

async fn bind<S: Store>(store: &S, remote: &str) -> Result<String, S::Error> {
    let remote = crate::trim_js(remote);
    if remote.is_empty() {
        return Err(S::invalid("Remote vault ID is required."));
    }
    if let Some(connection) = store.read().await? {
        if connection.remote_vault_id != remote {
            return Err(S::invalid(
                "Local sync store belongs to a different remote vault.",
            ));
        }
        return Ok(connection.local_vault_id);
    }
    let connection = Connection {
        local_vault_id: store.local_id().await?,
        remote_vault_id: remote.into(),
        last_pulled_cursor: 0,
    };
    store.write(&connection).await?;
    Ok(connection.local_vault_id)
}

#![recursion_limit = "256"]
mod account;

use account::Api;
use anyhow::Result;
use clap::{CommandFactory, Parser, Subcommand};
use std::path::{Path, PathBuf};
use sync_native::{app_data::AppData, credentials::Credentials};

#[derive(Parser)]
#[command(
    name = "synch",
    version,
    disable_version_flag = true,
    about = "End-to-end encrypted vault sync"
)]
struct Cli {
    #[arg(long, global = true, default_value = ".")]
    vault: PathBuf,
    #[arg(long, global = true, env = "SYNCH_API_URL")]
    api_url: Option<String>,
    #[arg(short = 'v', long, action = clap::ArgAction::Version, help = "Show the CLI version")]
    version: (),
    #[command(subcommand)]
    command: Option<Command>,
}
#[derive(Subcommand)]
enum Command {
    /// Sign in with a device code
    Login,
    /// Sign out and clear saved vault keys
    Logout,
    /// Manage the connection to a remote vault
    Vault {
        #[command(subcommand)]
        command: VaultCommand,
    },
    #[command(flatten)]
    Synchronize(SyncCommand),
    /// Display account, vault and local sync state
    Status {
        #[cfg(synch_adaptive_e2e)]
        #[arg(long, hide = true)]
        local_snapshot: bool,
    },
}
#[derive(Subcommand)]
enum SyncCommand {
    /// Download remote changes into a replica
    Pull,
    /// Synchronize once and exit
    Sync,
    /// Synchronize until interrupted
    Watch,
}
#[derive(Subcommand)]
enum VaultCommand {
    /// List remote vaults available to this account
    List,
    /// Unlock a remote vault for this directory
    Connect {
        /// Remote vault ID
        #[arg(long, conflicts_with = "target")]
        vault_id: Option<String>,
        /// Remote vault name or ID
        #[arg(value_name = "VAULT")]
        target: Option<String>,
    },
    /// Remove the saved remote vault connection for this directory
    Disconnect,
}
#[derive(Debug)]
struct UsageError(&'static str);
impl std::fmt::Display for UsageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for UsageError {}

const FALLBACK_API_BASE_URL: &str = "http://127.0.0.1:8787";

fn default_api_base_url() -> &'static str {
    option_env!("SYNCH_API_BASE_URL")
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .unwrap_or(FALLBACK_API_BASE_URL)
}

fn run(cli: Cli) -> Result<()> {
    let Some(command) = cli.command else {
        Cli::command().print_help()?;
        return Ok(());
    };
    let data = AppData::locate()?;
    #[cfg(synch_adaptive_e2e)]
    if let Command::Status {
        local_snapshot: true,
    } = command
    {
        anyhow::ensure!(
            std::env::var("SYNCH_TEST_SHARED").as_deref() == Ok("1"),
            "Local snapshots require a shared test fixture"
        );
        let replica = data
            .lookup(&cli.vault)?
            .ok_or(UsageError("No local replica"))?;
        println!("{}", serde_json::to_string(&replica.test_snapshot()?)?);
        return Ok(());
    }
    let state = data.credentials()?;
    let api = Api::new(
        cli.api_url
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| (!state.api_base_url.is_empty()).then_some(state.api_base_url.as_str()))
            .unwrap_or(default_api_base_url()),
    )?;
    match command {
        Command::Login => api.login(&data, &state),
        Command::Logout => api.logout(&data, &state),
        Command::Vault {
            command: VaultCommand::List,
        } => api.list_vaults(&state),
        Command::Vault {
            command: VaultCommand::Connect { vault_id, target },
        } => api.connect(
            &data,
            &state,
            &cli.vault,
            vault_id.as_deref(),
            target.as_deref(),
        ),
        Command::Vault {
            command: VaultCommand::Disconnect,
        } => api.disconnect(&data, &state, &cli.vault),
        Command::Status { .. } => status(&data, &api, &state, &cli.vault),
        Command::Synchronize(command) => synchronize(command, &data, &api, &state, &cli.vault),
    }
}
fn status(data: &AppData, api: &Api, state: &Credentials, root: &Path) -> Result<()> {
    println!("Vault: {}\nAPI server: {}", root.display(), api.base);
    println!(
        "Server version: {}",
        api.server_version().as_deref().unwrap_or("unknown")
    );
    let account = match state.token(&api.base) {
        None => "not signed in".into(),
        Some(token) => match api.identity(token) {
            Ok(Some(user)) => format!("signed in as {}", user.label()),
            Ok(None) => "session rejected; run `synch login`".into(),
            Err(e)
                if e.downcast_ref::<reqwest::Error>()
                    .is_some_and(|e| e.is_connect() || e.is_timeout()) =>
            {
                "stored session (network unreachable)".into()
            }
            Err(e) => return Err(e),
        },
    };
    println!("Account: {account}");
    let Some((replica, vault)) = data.lookup(root)?.and_then(|replica| {
        state
            .vaults
            .get(&replica.id())
            .filter(|_| state.api_base_url == api.base)
            .map(|vault| (replica, vault))
    }) else {
        println!("Remote vault: not connected (run `synch vault connect`)");
        return Ok(());
    };
    println!("Remote vault: {}", vault.remote_vault_id);
    println!("Local state: {}", replica.state_dir().display());
    let store = replica.inspect()?;
    let (id, _, cursor) = store.identity()?;
    let (progress, pending) = store.progress()?;
    println!(
        "Local vault ID: {id}\nLast pulled cursor: {cursor}\nEntries: {}/{} synced\nPending local changes: {}",
        progress.completed_entries,
        progress.total_entries,
        if pending { "yes" } else { "no" }
    );

    Ok(())
}
fn synchronize(
    command: SyncCommand,
    data: &AppData,
    api: &Api,
    state: &Credentials,
    root: &Path,
) -> Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sync_native::{Error, Executor, access::Access, session::Run};
    use zeroize::Zeroizing;
    let token = state
        .token(&api.base)
        .ok_or(crate::UsageError("Sign in with synch login first"))?;
    let user = api
        .identity(token)?
        .ok_or(crate::UsageError("Session rejected. Run synch login."))?;
    let replica = data.lookup(root)?.ok_or(crate::UsageError(
        "Connect this directory with synch vault connect first",
    ))?;
    let key = state
        .vaults
        .get(&replica.id())
        .filter(|v| v.user_id == user.id)
        .ok_or(crate::UsageError(
            "Connect this directory with synch vault connect first",
        ))?;
    let bytes = Zeroizing::new(STANDARD.decode(key.key.as_bytes())?);
    let store = replica.open(&api.base, &key.remote_vault_id)?;
    let reactor = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let _entered = reactor.enter();
    let access = Access::new(
        api.base.clone(),
        key.remote_vault_id.clone(),
        store.identity()?.0,
        Zeroizing::new(token.into()),
    )?
    .with_cli_version(env!("CARGO_PKG_VERSION"));
    let mut executor = Executor::default();
    let tasks = executor.tasks(Error::closed, Error::congested);
    executor.run(async {
        let run = Run::open(store, access, bytes, tasks).await?;
        match command {
            SyncCommand::Pull => run.pull().await,
            SyncCommand::Sync => run.synchronize().await,
            SyncCommand::Watch => run.watch(shutdown_signal()).await,
        }
    })?;
    Ok(())
}
fn main() -> std::process::ExitCode {
    match run(Cli::parse()) {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error:#}");
            if error.is::<UsageError>() {
                2.into()
            } else {
                std::process::ExitCode::FAILURE
            }
        }
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate()).expect("Cannot listen for SIGTERM");
        tokio::select! {_=terminate.recv()=>(),_=tokio::signal::ctrl_c()=>()}
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

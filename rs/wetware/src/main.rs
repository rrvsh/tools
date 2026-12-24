mod agent;
mod artifact;
mod peers;
mod web;

use agent::{Agent, Terminal};
use anyhow::{Context, Result, ensure};

const PROJECT: &str = "project:wetware";
const OWNER: &str = "alpha";
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt},
    path::Path,
};
use tokio::net::{TcpListener, UnixListener};

fn bind(path: &str) -> Result<UnixListener> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        ensure!(meta.file_type().is_socket(), "not a socket: {path}");
        fs::remove_file(path)?;
    }
    Ok(UnixListener::bind(path)?)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let dir = env::home_dir()
        .context("missing home")?
        .join(".local/state/wetware");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    let meta = dir.symlink_metadata()?;
    // SAFETY: geteuid has no arguments or preconditions.
    ensure!(
        meta.is_dir() && meta.mode() & 0o077 == 0 && meta.uid() == unsafe { libc::geteuid() },
        "unsafe wetware directory"
    );
    env::set_current_dir(dir)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open("daemon.lock")?;
    lock.try_lock()
        .context("another wetware daemon owns this directory")?;
    fs::create_dir_all("sessions")?;
    ensure!(Path::new("sessions").symlink_metadata()?.is_dir());
    let config = peers::Config::load().await?;
    let mut terminals = vec![(
        config.name.clone(),
        Terminal {
            name: "wetware",
            id: format!("wetware-{}", config.name),
            cwd: env::current_dir()?,
            socket: "pi.sock",
        },
    )];
    if config.name == OWNER {
        terminals.push((
            PROJECT.into(),
            Terminal {
                name: "wetware-project",
                id: "project-wetware".into(),
                cwd: env::home_dir()
                    .context("missing home")?
                    .join("Git/tools-wetware"),
                socket: "project.sock",
            },
        ));
    }
    let mut agents = std::collections::BTreeMap::new();
    for (key, terminal) in terminals {
        agents.insert(key, Agent::start(bind(terminal.socket)?, terminal));
    }
    let address = config.origin.clone();
    let app = web::router(config, agents)?;
    eprintln!("wetware: {address}");
    if let Some(local) = address.strip_prefix("http://") {
        axum::serve(TcpListener::bind(local).await?, app).await?;
    } else {
        axum::serve(bind("web.sock")?, app).await?;
    }
    Ok(())
}

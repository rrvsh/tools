mod agent;
mod artifact;
mod peers;
mod web;

use agent::{Agent, Terminal};
use anyhow::{Context, Result, ensure};

// Registry keys never become commands or paths without validation.
fn projects() -> Result<std::collections::BTreeSet<String>> {
    let path = env::home_dir()
        .context("missing home")?
        .join(".config/wetware/projects.json");
    let names: Vec<String> = match fs::read(path) {
        Ok(data) => serde_json::from_slice(&data)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            vec!["tools".into(), "wetware".into()]
        }
        Err(e) => return Err(e.into()),
    };
    ensure!(
        names.len() <= 32 && names.iter().all(|s| peers::label(s) && s.len() <= 32),
        "invalid project list"
    );
    Ok(names.into_iter().collect())
}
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
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create("zmx")?;
    ensure!(
        Path::new("zmx").symlink_metadata()?.is_dir(),
        "unsafe zmx directory"
    );
    // A live Pi retains its -e argument across daemon upgrades. Publish a
    // regular file atomically so /reload sees the current bridge, not a store path.
    let mut bridge = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open("bridge.ts.next")?;
    std::io::Write::write_all(&mut bridge, include_bytes!("../extension.ts"))?;
    fs::rename("bridge.ts.next", "bridge.ts")?;
    fs::create_dir_all("sessions")?;
    ensure!(Path::new("sessions").symlink_metadata()?.is_dir());
    let config = peers::Config::load().await?;
    let home = env::home_dir().context("missing home")?;
    let names = projects()?;
    let owner = env::var("WETWARE_PROJECT_HOST").unwrap_or_else(|_| "alpha".into());
    ensure!(peers::label(&owner));
    let mut terminals = vec![(
        config.name.clone(),
        Terminal {
            name: "wetware".into(),
            id: format!("wetware-{}", config.name),
            cwd: home.clone(),
            socket: "pi.sock".into(),
        },
    )];
    if config.name == owner {
        for name in &names {
            // Keep established terminal and socket names so upgrades reattach.
            let (terminal, socket) = match name.as_str() {
                "wetware" => ("wetware-project".into(), "project.sock".into()),
                "tools" => ("wetware-tools".into(), "tools.sock".into()),
                _ => (
                    format!("wetware-project-{name}"),
                    format!("project-{name}.sock"),
                ),
            };
            terminals.push((
                format!("project:{name}"),
                Terminal {
                    name: terminal,
                    id: format!("project-{name}"),
                    cwd: home.clone(),
                    socket,
                },
            ));
        }
    }
    let mut agents = std::collections::BTreeMap::new();
    for (key, terminal) in terminals {
        agents.insert(key, Agent::start(bind(&terminal.socket)?, terminal));
    }
    let address = config.origin.clone();
    let app = web::router(config, agents, &owner, &names)?;
    eprintln!("wetware: {address}");
    if let Some(local) = address.strip_prefix("http://") {
        axum::serve(TcpListener::bind(local).await?, app).await?;
    } else {
        axum::serve(bind("web.sock")?, app).await?;
    }
    Ok(())
}

#[path = "../daemon.rs"]
mod daemon;
#[path = "../files.rs"]
mod files;
#[path = "../settings.rs"]
mod settings;
#[path = "../streaming.rs"]
mod streaming;
#[path = "../web.rs"]
mod web;
#[path = "../workspace.rs"]
mod workspace;

use anyhow::{Result, ensure};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt},
    time::Duration,
};
use tokio::{
    net::{UnixListener, UnixStream},
    time::sleep,
};
use zmx_picker::{backend::Backend, directory, socket};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("peer") {
        return daemon::peer();
    }
    let root = directory();
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    let info = fs::symlink_metadata(root)?;
    ensure!(
        info.is_dir()
            && info.mode() & 0o077 == 0
            && info.uid() == fs::metadata(std::env::home_dir().unwrap())?.uid(),
        "unsafe picker directory"
    );
    if let Some(mode @ ("link" | "site")) = std::env::args().nth(1).as_deref() {
        let args = std::env::args_os().collect::<Vec<_>>();
        ensure!(args.len() == 3, "usage: zmx-pickerd {mode} PATH");
        println!(
            "{}",
            files::local_link(std::path::Path::new(&args[2]), mode == "site")?
        );
        return Ok(());
    }
    ensure!(
        std::env::args_os().len() == 1,
        "unknown picker daemon command"
    );
    if let Ok(info) = fs::symlink_metadata(socket()) {
        ensure!(
            info.file_type().is_socket()
                && matches!(UnixStream::connect(socket()).await,
            Err(e) if e.kind()==std::io::ErrorKind::ConnectionRefused),
            "picker socket in use"
        );
        fs::remove_file(socket())?;
    }
    let listener = UnixListener::bind(socket())?;
    let registry = daemon::Registry::start(Backend::discover()?);
    let web = registry.clone();
    // HTTP and HTTPS must serialize edits through the same store, even after retries.
    let settings = settings::Store::start(web::settings_schema());
    tokio::spawn(async move {
        loop {
            if let Err(error) = web::serve(web.clone(), settings.clone()).await {
                eprintln!("picker web unavailable: {error}");
            }
            sleep(Duration::from_secs(10)).await;
        }
    });
    loop {
        let (socket, _) = listener.accept().await?;
        let registry = registry.clone();
        tokio::spawn(async move {
            let _ = registry.handle(socket).await;
        });
    }
}

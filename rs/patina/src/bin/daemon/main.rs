mod daemon;
mod files;
mod settings;
mod streaming;
mod web;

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
    let tailnet = match std::env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [] => true,
        [mode] if mode == "--local" => false,
        [mode] if mode == "peer" => return daemon::peer(),
        [mode] if mode == "--tailnet" => true,
        _ => anyhow::bail!("usage: zmx-pickerd [--local | --tailnet | peer]"),
    };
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
    let local = if tailnet {
        None
    } else {
        Some(tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 8454)).await?)
    };
    tokio::spawn(async move {
        if let Some(listener) = local {
            if let Err(error) = web::local(listener, web, settings).await {
                eprintln!("local web unavailable: {error}");
            }
            return;
        }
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

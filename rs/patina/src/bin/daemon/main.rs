mod daemon;

use anyhow::{Result, ensure};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt},
};
use tokio::net::{UnixListener, UnixStream};
use zmx_picker::{backend::Backend, directory, socket};

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    match std::env::args().skip(1).collect::<Vec<_>>().as_slice() {
        [] => (),
        [mode] if mode == "peer" => return daemon::peer(),
        _ => anyhow::bail!("usage: zmx-pickerd [peer]"),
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

    loop {
        let (socket, _) = listener.accept().await?;
        let registry = registry.clone();
        tokio::spawn(async move {
            let _ = registry.handle(socket).await;
        });
    }
}

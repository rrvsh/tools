pub mod backend;
pub mod doctor;

use backend::HostSnapshot;
use std::{
    io::{BufRead, BufReader, Read, Write},
    os::unix::net::UnixStream,
    path::PathBuf,
    time::Duration,
};

pub fn directory() -> PathBuf {
    std::env::home_dir()
        .expect("home directory")
        .join(".local/state/zmx-threads")
}

pub fn socket() -> PathBuf {
    directory().join("patina-v1.sock")
}

// Discovery is an optimisation, never a prerequisite for opening a terminal.
fn registry_snapshot(host: &str, local: bool) -> Option<HostSnapshot> {
    let mut stream = UnixStream::connect(socket()).ok()?;
    let deadline = Some(Duration::from_millis(350));
    stream.set_read_timeout(deadline).ok()?;
    stream.set_write_timeout(deadline).ok()?;
    writeln!(stream, "{}", serde_json::json!({"op":"fleet","host":host})).ok()?;
    let mut line = String::new();
    BufReader::new(stream.take(4 << 20))
        .read_line(&mut line)
        .ok()?;
    let snapshot: HostSnapshot = serde_json::from_str(&line).ok()?;
    (snapshot.name == host && snapshot.local == local).then_some(snapshot)
}

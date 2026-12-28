//! An explicit Pi writer without a bridge can block a second writer, but
//! only a registered bridge can appear in the directory or receive commands.
use super::*;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use tokio::process::Command;

fn launch_id(args: &str) -> Option<&str> {
    let mut fields = args.split_whitespace();
    fields.next()?;
    while let Some(flag) = fields.next() {
        let value = match flag {
            "--session-id" => fields.next()?,
            "--session" => {
                fields
                    .next()?
                    .rsplit('/')
                    .next()?
                    .strip_suffix(".jsonl")?
                    .split_once('_')?
                    .1
            }
            "--" | "--fork" => return None,
            _ => continue,
        };
        return valid(value).then_some(value);
    }
    None
}

pub async fn writer_ids(
    a: &Peer,
    live: &[(PathBuf, V)],
) -> Result<std::collections::HashSet<String>> {
    // Inspect only authenticated local Pi control sockets, never the full process list.
    let control = a.home.join(".local/state/zmx-threads/control");
    if !control.is_dir() {
        return Ok(Default::default());
    }
    let mut ids = vec![];
    for entry in fs::read_dir(control)? {
        let entry = entry?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.strip_suffix(".sock"))
            .and_then(|v| v.parse::<u32>().ok())
        else {
            continue;
        };
        if !entry.file_type()?.is_socket() || live.iter().any(|(_, row)| row["pid"] == pid) {
            continue;
        }
        // Stale paths survive crashes, and a PID may already have been reused.
        match timeout(
            Duration::from_millis(500),
            UnixStream::connect(entry.path()),
        )
        .await?
        {
            Ok(socket) => {
                let cred = socket.peer_cred()?;
                if cred.pid() == Some(pid as i32) && cred.uid() == fs::metadata(&a.root)?.uid() {
                    ids.push(pid.to_string());
                }
            }
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                ) => {}
            Err(e) => return Err(e.into()),
        }
    }
    if ids.is_empty() {
        return Ok(Default::default());
    }
    // Only query Pi control PIDs, and never publish command lines or paths.
    let result = Command::new("ps")
        .args(["-ww", "-p", &ids.join(","), "-o", "pid=,tty=,args="])
        .output()
        .await?;
    ensure!(
        result.status.success() || result.status.code() == Some(1),
        "cannot inspect Pi terminals"
    );
    let mut writers = std::collections::HashSet::new();
    for line in String::from_utf8_lossy(&result.stdout).lines() {
        let Some((_, line)) = line.trim().split_once(char::is_whitespace) else {
            continue;
        };
        let Some((tty, args)) = line.trim_start().split_once(char::is_whitespace) else {
            continue;
        };
        let args = args.trim_start();
        if tty.starts_with('?')
            || args
                .split_whitespace()
                .next()
                .and_then(|exe| FilePath::new(exe).file_name())
                .is_none_or(|exe| exe != "pi")
        {
            continue;
        }
        if let Some(id) = launch_id(args) {
            writers.insert(id.to_owned());
        }
    }
    Ok(writers)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_explicit_identity() {
        assert_eq!(
            launch_id("pi --session /path/2026-01-01_project-a_b.jsonl --session-dir /path"),
            Some("project-a_b")
        );
        assert_eq!(launch_id("pi --session-id project-a"), Some("project-a"));
        for args in [
            "pi --fork a.jsonl",
            "pi --resume",
            "pi -- --session-id foo",
            "pi --session-id ../bad",
        ] {
            assert_eq!(launch_id(args), None)
        }
    }
}

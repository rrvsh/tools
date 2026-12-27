//! Compatibility for terminals started before automatic Pi registration.
//! Process metadata is a hint for display and conflict detection, never a send target.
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

pub async fn unregistered(a: &Peer, live: &[(PathBuf, V)]) -> Result<Vec<V>> {
    // zmx-status created these PID-tagged sockets before v0.5. Never write
    // to them: they control migrations and do not implement Wetware commands.
    let control = a.home.join(".local/state/zmx-threads/control");
    if !control.is_dir() {
        return Ok(Vec::new());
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
        return Ok(Vec::new());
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
    let mut rows = vec![];
    for line in String::from_utf8_lossy(&result.stdout).lines() {
        let Some((pid, line)) = line.trim().split_once(char::is_whitespace) else {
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
        let pid = pid.parse::<u32>()?;
        let id = launch_id(args).map_or_else(|| format!("terminal-{pid}"), str::to_owned);
        let legacy = a.home.join(".local/state/wetware/sessions");
        let route = if args.contains(&format!("--session-dir {} ", legacy.display())) {
            id.strip_prefix("project-")
                .map(|p| format!("projects/{p}"))
                .or_else(|| id.strip_prefix("wetware-").map(|h| format!("hosts/{h}")))
        } else {
            None
        };
        rows.push(json!({"id":id,"pid":pid,"name":id,"state":"terminal","terminal":tty,"legacy":route,"unregistered":true}));
    }
    Ok(rows)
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

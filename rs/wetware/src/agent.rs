use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::{env, fs::File, os::fd::FromRawFd, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    process::Command,
    sync::{mpsc, oneshot, watch},
    time::{sleep, timeout},
};

#[derive(Clone, Default, Debug, Deserialize, Serialize, PartialEq)]
pub struct Snapshot {
    pub runtime: String,
    pub status: String,
    #[serde(default)]
    pub activity: Activity,
    #[serde(default)]
    pub queue: Vec<serde_json::Value>,
    #[serde(default)]
    pub consumed: Vec<String>,
    #[serde(default)]
    pub controls: bool,
    #[serde(default)]
    pub turns: Vec<Turn>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct Activity {
    pub jobs: usize,
    pub agents: usize,
    pub tools: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Turn {
    pub role: String,
    #[serde(default)]
    pub streaming: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tool: String,
    pub text: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Message {
    pub runtime: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub mode: String,
    pub text: String,
}

type Request = (Message, oneshot::Sender<bool>);

#[derive(Clone)]
pub struct Agent {
    pub view: watch::Receiver<Snapshot>,
    requests: mpsc::Sender<Request>,
}

pub struct Terminal {
    pub name: String,
    pub id: String,
    pub cwd: std::path::PathBuf,
    pub socket: String,
}

impl Agent {
    pub fn start(socket: UnixListener, terminal: Terminal) -> Self {
        let (tx, view) = watch::channel(Snapshot::default());
        let (requests, mut inbox) = mpsc::channel::<Request>(1);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    Ok((channel, _)) = socket.accept() => {
                        if let Err(err) = bridge(channel, &tx, &mut inbox).await {
                            eprintln!("pi disconnected: {err}");
                        }
                        tx.send_replace(Snapshot::default());
                    }
                    Some((_, reply)) = inbox.recv() => { let _ = reply.send(false); }
                }
            }
        });
        tokio::spawn(supervise(terminal, view.clone()));
        Self { view, requests }
    }

    pub async fn send(&self, msg: Message) -> Result<bool> {
        let (tx, rx) = oneshot::channel();
        self.requests
            .try_send((msg, tx))
            .map_err(|_| anyhow::anyhow!("bridge busy"))?;
        Ok(timeout(Duration::from_secs(5), rx).await??)
    }
}

// Exactly one request can be in flight. A disconnect drops its reply channel;
// never replay an unconfirmed message into a replacement Pi.
async fn bridge(
    socket: UnixStream,
    tx: &watch::Sender<Snapshot>,
    inbox: &mut mpsc::Receiver<Request>,
) -> Result<()> {
    let (reader, mut writer) = socket.into_split();
    let mut reader = BufReader::new(reader);
    let mut buf = Vec::new();
    let mut pending: Option<oneshot::Sender<bool>> = None;
    loop {
        let mut limited = (&mut reader).take((4 << 20) - buf.len() as u64);
        tokio::select! {
            read = limited.read_until(b'\n', &mut buf) => {
                ensure!(read? > 0 && buf.last()==Some(&b'\n'), "invalid bridge frame");
                if let Ok(accepted) = serde_json::from_slice::<bool>(&buf) {
                    if let Some(reply) = pending.take() { let _ = reply.send(accepted); }
                } else {
                    let snapshot: Snapshot = serde_json::from_slice(&buf)?;
                    ensure!(!snapshot.runtime.is_empty());
                    tx.send_replace(snapshot);
                }
                buf.clear();
            }
            Some((msg,reply)) = inbox.recv(), if pending.is_none() => {
                if reply.is_closed() || msg.runtime.is_empty() || msg.runtime != tx.borrow().runtime {
                    let _ = reply.send(false);
                    continue;
                }
                let mut line = serde_json::to_vec(&msg)?;
                line.push(b'\n');
                writer.write_all(&line).await?;
                pending = Some(reply);
            }
            _ = sleep(Duration::from_secs(20)) => anyhow::bail!("missing pi heartbeat"),
        }
    }
}

fn zmx() -> Command {
    let mut command = Command::new("zmx");
    command
        .env_remove("ZMX_SESSION")
        .env("ZMX_SESSION_PREFIX", "")
        .kill_on_drop(true);
    command
}

async fn supervise(terminal: Terminal, agent: watch::Receiver<Snapshot>) {
    let mut delay = 1;
    loop {
        if agent.borrow().runtime.is_empty() {
            if let Err(err) = launch(&terminal).await {
                eprintln!("{}: {err}", terminal.name);
            }
            sleep(Duration::from_secs(delay)).await;
            delay = (delay * 2).min(30);
        } else {
            delay = 1;
            sleep(Duration::from_secs(2)).await;
        }
    }
}

fn saved_session(dir: &std::path::Path, id: &str) -> Result<Option<std::path::PathBuf>> {
    use std::io::{BufRead, BufReader};
    let suffix = format!("_{id}.jsonl");
    let mut found = None;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if !entry.file_name().to_string_lossy().ends_with(&suffix) {
            continue;
        }
        ensure!(
            found.is_none() && entry.file_type()?.is_file(),
            "ambiguous or invalid session for {id}"
        );
        let mut header = String::new();
        BufReader::new(File::open(entry.path())?).read_line(&mut header)?;
        let session: serde_json::Value = serde_json::from_str(&header)?;
        ensure!(
            session["type"] == "session" && session["id"] == id,
            "unexpected session identity for {id}"
        );
        found = Some(entry.path());
    }
    Ok(found)
}

async fn launch(terminal: &Terminal) -> Result<()> {
    let private = env::current_dir()?.join("zmx");
    // An old bridge may still be reconnecting after an upgrade. Never start a
    // second writer for its session file, even across ZMX namespaces.
    for directory in [None, Some(&private)] {
        let mut list = zmx();
        if let Some(dir) = directory {
            list.env("ZMX_DIR", dir);
        }
        let sessions = timeout(
            Duration::from_secs(5),
            list.args(["list", "--short"]).output(),
        )
        .await??;
        ensure!(sessions.status.success(), "cannot read zmx sessions");
        if String::from_utf8(sessions.stdout)?
            .lines()
            .any(|n| n == terminal.name)
        {
            return Ok(());
        }
    }

    let mut master = -1;
    let mut slave = -1;
    let mut size = libc::winsize {
        ws_row: 40,
        ws_col: 120,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: openpty writes two fresh owned descriptors on success.
    let (master, slave) = unsafe {
        if libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &raw mut size,
        ) != 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        let pair = (File::from_raw_fd(master), File::from_raw_fd(slave));
        for fd in [master, slave] {
            if libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) == -1 {
                return Err(std::io::Error::last_os_error().into());
            }
        }
        pair
    };
    let sessions = env::current_dir()?.join("sessions");
    let mut child = zmx();
    child
        .env("ZMX_DIR", private)
        .current_dir(&terminal.cwd)
        .args(["attach", &terminal.name, "pi"]);
    // --session-id only finds sessions created in this cwd. After migration
    // that silently creates a second conversation instead of resuming the first.
    if let Some(file) = saved_session(&sessions, &terminal.id)? {
        child.arg("--session").arg(file);
    } else {
        child.args(["--session-id", &terminal.id]);
    }
    let mut child = child
        .arg("--session-dir")
        .arg(sessions)
        .arg("-e")
        .arg(env::current_dir()?.join("bridge.ts"))
        .env("TERM", "xterm-256color")
        .env("WETWARE_ID", &terminal.id)
        .env("WETWARE_TERMINAL", &terminal.name)
        .env("WETWARE_SOCKET", env::current_dir()?.join(&terminal.socket))
        .stdin(slave.try_clone()?)
        .stdout(slave.try_clone()?)
        .stderr(Stdio::from(slave))
        .spawn()?;
    // Detach only this bootstrap client. Other terminals can attach normally.
    sleep(Duration::from_millis(800)).await;
    drop(master);
    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        child.kill().await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_exact_history_across_working_directories() {
        let dir = env::temp_dir().join(format!("wetware-history-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let id = "project-demo";
        assert!(saved_session(&dir, id).unwrap().is_none());
        let file = dir.join("old_project-demo.jsonl");
        std::fs::write(&file, r#"{"type":"session","id":"other"}"#).unwrap();
        assert!(saved_session(&dir, id).is_err());
        let header = r#"{"type":"session","id":"project-demo","cwd":"/old"}"#;
        std::fs::write(&file, header).unwrap();
        assert_eq!(saved_session(&dir, id).unwrap(), Some(file));
        std::fs::write(dir.join("another_project-demo.jsonl"), header).unwrap();
        assert!(saved_session(&dir, id).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn runtime_scoped_delivery_and_disconnect() {
        let (socket, mut pi) = UnixStream::pair().unwrap();
        let (tx, mut view) = watch::channel(Snapshot::default());
        let (requests, mut inbox) = mpsc::channel(1);
        let worker = tokio::spawn(async move { bridge(socket, &tx, &mut inbox).await });
        pi.write_all(b"{\"runtime\":\"new\",\"status\":\"idle\"}\n")
            .await
            .unwrap();
        view.changed().await.unwrap();
        let agent = Agent { view, requests };
        let message = |runtime: &str| Message {
            runtime: runtime.into(),
            id: String::new(),
            mode: String::new(),
            text: "hello".into(),
        };
        assert!(!agent.send(message("old")).await.unwrap());
        let mut pi = BufReader::new(pi);
        let (result, ()) = tokio::join!(agent.send(message("new")), async {
            let mut line = String::new();
            pi.read_line(&mut line).await.unwrap();
            assert_eq!(
                serde_json::from_str::<Message>(&line).unwrap().runtime,
                "new"
            );
            pi.write_all(b"true\n").await.unwrap();
        });
        assert!(result.unwrap());
        let (result, ()) = tokio::join!(agent.send(message("new")), async move {
            pi.read_line(&mut String::new()).await.unwrap();
            drop(pi);
        });
        assert!(result.is_err());
        assert!(worker.await.unwrap().is_err());
    }
}

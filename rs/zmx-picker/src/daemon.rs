use anyhow::{Context, Result, ensure};
use futures_util::future::join_all;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read, Write},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    process::{Child, Command},
    sync::watch,
    time::{sleep, timeout},
};
use zmx_picker::{
    backend::{Backend, HostSnapshot, HostState, load_host, ssh_options},
    directory, socket,
};

const DEADLINE: Duration = Duration::from_secs(6);
const MAX: u64 = 4 << 20;

// SSH runs this fixed command, never a command containing browser input.
pub fn peer() -> Result<()> {
    let mut socket = std::os::unix::net::UnixStream::connect(socket())?;
    let mut request = String::new();
    let mut input = io::stdin().lock();
    input.by_ref().take(65536).read_line(&mut request)?;
    let op = serde_json::from_str::<Value>(&request)?;
    ensure!(matches!(
        op["op"].as_str(),
        Some("local" | "watch" | "send")
    ));
    socket.write_all(request.as_bytes())?;
    std::thread::spawn(|| {
        io::copy(&mut io::stdin(), &mut io::sink()).ok();
        std::process::exit(0);
    });
    drop(input);
    io::copy(&mut socket, &mut io::stdout())?;
    Ok(())
}

pub struct Pipe {
    reader: BufReader<Box<dyn AsyncRead + Unpin + Send>>,
    _ssh: Option<Child>,
}

impl Pipe {
    async fn connect(host: &HostSnapshot, request: &Value) -> Result<Self> {
        let line = format!("{request}\n");
        if host.local {
            let mut stream = UnixStream::connect(socket()).await?;
            stream.write_all(line.as_bytes()).await?;
            return Ok(Self {
                reader: BufReader::new(Box::new(stream)),
                _ssh: None,
            });
        }
        let mut child = Command::new("ssh")
            .args(ssh_options(false))
            .args([
                "-T",
                "-oForwardAgent=no",
                "-oStrictHostKeyChecking=yes",
                "--",
                &host.name,
                "zmx-pickerd peer",
            ])
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(line.as_bytes())
            .await?;
        Ok(Self {
            reader: BufReader::new(Box::new(child.stdout.take().unwrap())),
            _ssh: Some(child),
        })
    }

    pub async fn read(&mut self) -> Result<Value> {
        let mut line = String::new();
        (&mut self.reader).take(MAX).read_line(&mut line).await?;
        ensure!(line.ends_with('\n'), "peer disconnected");
        Ok(serde_json::from_str(&line)?)
    }
}

#[derive(Clone)]
pub struct Registry {
    pub signing_key: Option<[u8; 32]>,
    pub hosts: watch::Receiver<Vec<HostSnapshot>>,
    demand: Arc<std::sync::Mutex<std::time::Instant>>,
}

impl Registry {
    pub fn start(backend: Backend) -> Self {
        let (tx, hosts) = watch::channel(backend.placeholders());
        let registry = Self {
            signing_key: crate::files::load_key()
                .map_err(|error| eprintln!("file links unavailable: {error}"))
                .ok(),
            hosts,
            demand: Arc::new(std::sync::Mutex::new(std::time::Instant::now())),
        };
        for (i, host) in backend.placeholders().into_iter().enumerate() {
            let tx = tx.clone();
            let demand = registry.demand.clone();
            tokio::spawn(async move {
                loop {
                    // Only a local UI requests fleet discovery. A peer never fans out again.
                    let requested = demand.lock().unwrap().elapsed() < Duration::from_secs(7);
                    {
                        // Never hand the picker a remote snapshot retained while the fleet was idle.
                        let snapshot = if host.local || requested {
                            discover(&host).await
                        } else {
                            host.clone()
                        };
                        tx.send_if_modified(|fleet| {
                            if fleet[i] == snapshot {
                                return false;
                            }
                            fleet[i] = snapshot;
                            true
                        });
                    }
                    sleep(Duration::from_secs(2)).await;
                }
            });
        }
        registry
    }

    pub fn touch(&self) {
        *self.demand.lock().unwrap() = std::time::Instant::now();
    }

    pub async fn handle(self, mut client: UnixStream) -> Result<()> {
        let mut line = String::new();
        timeout(
            DEADLINE,
            BufReader::new((&mut client).take(65536)).read_line(&mut line),
        )
        .await??;
        let req: Value = serde_json::from_str(&line)?;
        let op = req["op"].as_str().context("missing op")?;
        if op == "local" || op == "fleet" {
            if op == "fleet" {
                self.touch();
            }
            let frame = {
                let hosts = self.hosts.borrow();
                let host = hosts
                    .iter()
                    .find(|h| {
                        if op == "local" {
                            h.local
                        } else {
                            Some(h.name.as_str()) == req["host"].as_str()
                        }
                    })
                    .context("host")?;
                ensure!(!matches!(host.state, HostState::Connecting));
                format!("{}\n", serde_json::to_string(host)?)
            };
            client.write_all(frame.as_bytes()).await?;
            return Ok(());
        }
        ensure!(matches!(op, "watch" | "send"));
        let runtime = req["runtime"].as_str().context("runtime")?;
        let pid = self.hosts.borrow()[0]
            .sessions
            .iter()
            .find(|s| s.chat.as_deref() == Some(runtime))
            .and_then(|s| s.pi_pid)
            .context("gone")?;
        let mut bridge = UnixStream::connect(directory().join(format!("chat/{pid}.sock"))).await?;
        bridge.write_all(line.as_bytes()).await?;
        if op == "watch"
            && let Some(key) = self.signing_key
        {
            let home = std::env::home_dir().context("home")?;
            let mut input = BufReader::new(bridge);
            loop {
                let mut frame = String::new();
                let mut bounded = (&mut input).take(MAX);
                let mut closed = [0u8];
                tokio::select! {
                    _=client.read(&mut closed)=>break,
                    result=bounded.read_line(&mut frame)=>if result? == 0 {break;},
                }
                ensure!(frame.ends_with('\n'));
                if frame.contains("\"messages\":") {
                    let dir = home.clone();
                    frame = tokio::task::spawn_blocking(move || -> Result<String> {
                        let mut data: Value = serde_json::from_str(&frame)?;
                        crate::files::annotate(&mut data, &dir, &key);
                        Ok(format!("{data}\n"))
                    })
                    .await??;
                }
                client.write_all(frame.as_bytes()).await?;
            }
        } else {
            tokio::io::copy_bidirectional(&mut client, &mut bridge).await?;
        }
        Ok(())
    }
}

async fn discover(host: &HostSnapshot) -> HostSnapshot {
    if !host.local {
        let result = timeout(DEADLINE, async {
            let mut pipe = Pipe::connect(host, &json!({"op":"local"})).await?;
            let snapshot: HostSnapshot = serde_json::from_value(pipe.read().await?)?;
            ensure!(snapshot.name == host.name && snapshot.local);
            Ok::<_, anyhow::Error>(snapshot)
        })
        .await;
        if let Ok(Ok(mut snapshot)) = result {
            snapshot.local = false;
            return snapshot;
        }
    }
    let (name, local) = (host.name.clone(), host.local);
    let mut snapshot = tokio::task::spawn_blocking(move || load_host(name, local))
        .await
        .unwrap();
    if local {
        join_all(snapshot.sessions.iter_mut().map(|s| async move {
            let Some(pid) = s.pi_pid else { return };
            if s.state == zmx_picker::backend::AgentState::Pending {
                return;
            }
            let result = timeout(Duration::from_millis(500), async {
                let mut bridge =
                    UnixStream::connect(directory().join(format!("chat/{pid}.sock"))).await?;
                bridge.write_all(b"{\"op\":\"identify\"}\n").await?;
                let mut line = String::new();
                BufReader::new(bridge.take(4096))
                    .read_line(&mut line)
                    .await?;
                let meta: Value = serde_json::from_str(&line)?;
                ensure!(meta["name"] == s.key.name);
                Ok::<_, anyhow::Error>(meta["runtime"].as_str().context("runtime")?.to_owned())
            })
            .await;
            s.chat = result.ok().and_then(Result::ok);
        }))
        .await;
    }
    snapshot
}

pub async fn open(host: &HostSnapshot, request: &Value) -> Result<(Pipe, Value)> {
    timeout(DEADLINE, async {
        let mut pipe = Pipe::connect(host, request).await?;
        let first = pipe.read().await?;
        Ok((pipe, first))
    })
    .await?
}

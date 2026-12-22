use anyhow::{Context, Result, ensure};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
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
    backend::{
        AgentState, Backend, CreationError, HostSnapshot, HostState, SessionPlan, load_host,
        ssh_options,
    },
    directory, socket,
};

const DEADLINE: Duration = Duration::from_secs(6);
const MAX: u64 = 4 << 20;

// An older peer must NOT treat this as the legacy random-name creation operation.
pub const CREATE_NAMED: &str = "create-named";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Creation {
    key: String,
    name: String,
}

impl Creation {
    pub fn plan(&self, host: &HostSnapshot) -> Result<SessionPlan, CreationError> {
        if self.key.len() != 32
            || !self
                .key
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(CreationError::Invalid("Invalid creation key."));
        }
        SessionPlan::new(
            &host.name,
            &self.name,
            true,
            host.sessions.iter(),
            Some(&self.key),
        )
    }

    fn chat<'a>(&self, host: &'a HostSnapshot, plan: &SessionPlan, pid: u32) -> Option<&'a str> {
        host.sessions
            .iter()
            .find(|s| {
                s.key == plan.key
                    && s.state != AgentState::Pending
                    && s.pi_pid == Some(pid)
                    && s.pi_creation.as_deref() == Some(&self.key)
            })?
            .chat
            .as_deref()
    }
}

// SSH runs this fixed command, never a command containing browser input.
pub fn peer() -> Result<()> {
    let mut socket = std::os::unix::net::UnixStream::connect(socket())?;
    let mut request = String::new();
    let mut input = io::stdin().lock();
    input.by_ref().take(65536).read_line(&mut request)?;
    let op = serde_json::from_str::<Value>(&request)?;
    ensure!(matches!(
        op["op"].as_str(),
        Some("local" | "watch" | "send" | CREATE_NAMED)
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

    async fn create_named(&self, target: &str, request: Creation) -> Result<Value> {
        let mut hosts = self.hosts.clone();
        let plan = {
            let host = &hosts.borrow()[0];
            ensure!(host.local && host.name == target, "wrong destination");
            match request.plan(host) {
                Ok(plan) => plan,
                Err(CreationError::Invalid(_)) => return Ok(json!({"error":"invalid"})),
                Err(CreationError::Conflict(_)) => return Ok(json!({"error":"conflict"})),
            }
        };
        let output = timeout(
            Duration::from_secs(35),
            Command::new("zmx-thread")
                .args([CREATE_NAMED, &plan.helper_name(), &request.key])
                .args(plan.startup())
                .kill_on_drop(true)
                .output(),
        )
        .await??;
        ensure!(output.status.success());
        match output.stdout.as_slice() {
            b"conflict\n" => return Ok(json!({"error":"conflict"})),
            b"invalid\n" => return Ok(json!({"error":"invalid"})),
            _ => {}
        }
        #[derive(Deserialize)]
        struct Started {
            pid: u32,
        }
        let Started { pid } = serde_json::from_slice(&output.stdout)?;
        // A stale snapshot or a same-name replacement must never supply the route.
        let fleet = timeout(
            Duration::from_secs(8),
            hosts.wait_for(|fleet| request.chat(&fleet[0], &plan, pid).is_some()),
        )
        .await??;
        Ok(json!({"id":request.chat(&fleet[0], &plan, pid).context("missing bridge")?}))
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
        if op == CREATE_NAMED {
            let request: Creation = serde_json::from_value(req["request"].clone())?;
            let reply = self
                .create_named(req["host"].as_str().context("target")?, request)
                .await?;
            client.write_all(format!("{reply}\n").as_bytes()).await?;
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
            let mut previous = Value::Null;
            loop {
                let mut frame = String::new();
                let mut bounded = (&mut input).take(MAX);
                let mut closed = [0u8];
                tokio::select! {
                    _=client.read(&mut closed)=>break,
                    result=bounded.read_line(&mut frame)=>if result? == 0 {break;},
                }
                ensure!(frame.ends_with('\n'));
                if frame.contains("\"messages\":") || frame.contains("](") || frame.contains("]:") {
                    let dir = home.clone();
                    (frame, previous) = tokio::task::spawn_blocking(move || -> Result<_> {
                        let mut data: Value = serde_json::from_str(&frame)?;
                        crate::files::annotate(&mut data, &dir, &key, &previous);
                        let mut output = format!("{data}\n");
                        // Oversized metadata must not break the bounded watch pipe.
                        if output.len() as u64 > MAX {
                            data.as_object_mut()
                                .context("watch frame")?
                                .remove("preview_files");
                            output = format!("{data}\n");
                        }
                        Ok((output, data["preview_files"].take()))
                    })
                    .await??;
                } else {
                    previous = Value::Null;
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
                let runtime = meta["runtime"].as_str().context("runtime")?.to_owned();
                s.conversation = meta["session"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 128)
                    .map(str::to_owned);
                Ok::<_, anyhow::Error>(runtime)
            })
            .await;
            s.chat = result.ok().and_then(Result::ok);
        }))
        .await;
    }
    snapshot
}

pub async fn open(host: &HostSnapshot, request: &Value) -> Result<(Pipe, Value)> {
    let deadline = if request["op"] == CREATE_NAMED {
        Duration::from_secs(50)
    } else {
        DEADLINE
    };
    timeout(deadline, async {
        let mut pipe = Pipe::connect(host, request).await?;
        let first = pipe.read().await?;
        Ok((pipe, first))
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    const KEY: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn named_creation_requires_an_explicit_name_and_fixed_protocol() {
        assert_ne!(CREATE_NAMED, "create");
        for bad in [
            json!({"key":KEY}),
            json!({"key":KEY,"name":"n","command":"arbitrary"}),
            json!({"name":"n"}),
        ] {
            assert!(serde_json::from_value::<Creation>(bad).is_err());
        }
        let target = HostSnapshot {
            name: "alpha".into(),
            local: false,
            state: HostState::Reachable,
            sessions: vec![],
        };
        for bad in [
            json!({"key":"bad","name":"n"}),
            json!({"key":KEY.to_uppercase(),"name":"n"}),
            json!({"key":KEY,"name":"--help"}),
        ] {
            assert!(matches!(
                serde_json::from_value::<Creation>(bad)
                    .unwrap()
                    .plan(&target),
                Err(CreationError::Invalid(_))
            ));
        }
    }

    #[test]
    fn replay_needs_the_same_nonpending_pi_and_verified_bridge() {
        let request = Creation {
            key: KEY.into(),
            name: "  study  ".into(),
        };
        let mut host: HostSnapshot = serde_json::from_value(json!({
            "name":"alpha", "local":true, "state":"Reachable", "sessions":[{
                "key":{"host":"alpha","name":"study"},"title":"study", "clients":0,
                "state":"Waiting", "active_jobs":0,"background":0,"subagents":0,"compacting":false,
                "move_token":"", "pi_pid":42,"chat":"route", "pi_creation":KEY
            }]
        }))
        .unwrap();
        let plan = request.plan(&host).unwrap();
        assert_eq!(plan.startup(), ["fish", "-ilC", "pi"]);
        assert_eq!(request.chat(&host, &plan, 42), Some("route"));
        assert_eq!(request.chat(&host, &plan, 43), None);
        host.sessions[0].state = AgentState::Pending;
        assert!(matches!(
            request.plan(&host),
            Err(CreationError::Conflict(_))
        ));
        assert_eq!(request.chat(&host, &plan, 42), None);
        host.sessions[0].state = AgentState::Waiting;
        host.sessions[0].pi_creation = None;
        assert!(matches!(
            request.plan(&host),
            Err(CreationError::Conflict(_))
        ));
        assert_eq!(request.chat(&host, &plan, 42), None);
    }
}

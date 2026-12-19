use std::{
    collections::HashMap,
    io::{self, Read},
    process::{Command, Output, Stdio},
    sync::mpsc,
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, PartialEq, Clone, Debug, Eq, Hash)]
pub struct SessionKey {
    pub host: String,
    pub name: String,
}

#[derive(Serialize, Deserialize, PartialEq, Clone, Copy, Debug, Eq)]
pub enum AgentState {
    Waiting,
    Working,
    Idle,
    Pending,
}

impl Session {
    pub fn label(&self) -> &'static str {
        state_label(self.state)
    }
    pub fn marker(&self) -> &'static str {
        // Web lists only live Pi sessions. Show main-thread availability first.
        if self.compacting || self.state == AgentState::Working {
            "●"
        } else if self.background > 0 || self.subagents > 0 {
            "◆"
        } else {
            "!"
        }
    }
}

impl HostSnapshot {
    pub fn live_count(&self) -> usize {
        self.sessions.iter().filter(|s| s.chat.is_some()).count()
    }
}

impl AgentState {
    pub fn marker(self, jobs: usize) -> &'static str {
        if jobs > 0 {
            return "◆";
        }
        match self {
            Self::Waiting | Self::Pending => "!",
            Self::Working => "●",
            Self::Idle => "·",
        }
    }
}

#[derive(Serialize, Deserialize, PartialEq, Clone, Debug)]
pub struct Session {
    pub key: SessionKey,
    pub title: String,
    pub clients: usize,
    pub state: AgentState,
    pub active_jobs: usize,
    pub background: usize,
    pub subagents: usize,
    pub compacting: bool,
    pub move_token: String,
    pub pi_pid: Option<u32>,
    pub chat: Option<String>,
}

#[derive(Serialize, Deserialize, PartialEq, Clone, Debug)]
pub enum HostState {
    Connecting,
    Reachable,
    Unreachable(String),
}

#[derive(Serialize, Deserialize, PartialEq, Clone, Debug)]
pub struct HostSnapshot {
    pub name: String,
    pub local: bool,
    pub state: HostState,
    pub sessions: Vec<Session>,
}

#[derive(Clone, Debug)]
pub struct Backend {
    local_host: String,
    hosts: Vec<String>,
}

impl Backend {
    pub fn discover() -> Result<Self> {
        let output = Command::new("hostname")
            .arg("-s")
            .output()
            .context("could not determine the local hostname")?;
        if !output.status.success() {
            bail!("hostname -s failed");
        }
        Ok(Self::with_local_host(
            String::from_utf8_lossy(&output.stdout).trim().to_owned(),
        ))
    }

    pub(crate) fn with_local_host(local_host: String) -> Self {
        let configured =
            std::env::var("ZMX_PICKER_HOSTS").unwrap_or_else(|_| "alpha,kikir,nemesis".to_owned());
        let mut hosts = vec![local_host.clone()];
        for host in configured
            .split(',')
            .map(str::trim)
            .filter(|host| !host.is_empty())
        {
            if !hosts.iter().any(|known| known == host) {
                hosts.push(host.to_owned());
            }
        }
        Self { local_host, hosts }
    }

    pub(crate) fn has_host(&self, host: &str) -> bool {
        self.hosts.iter().any(|known| known == host)
    }

    pub fn local_host(&self) -> &str {
        &self.local_host
    }

    pub fn placeholders(&self) -> Vec<HostSnapshot> {
        self.hosts
            .iter()
            .map(|host| HostSnapshot {
                name: host.clone(),
                local: host == &self.local_host,
                state: HostState::Connecting,
                sessions: Vec::new(),
            })
            .collect()
    }

    pub fn load(&self) -> mpsc::Receiver<HostSnapshot> {
        let (tx, rx) = mpsc::channel();
        for host in &self.hosts {
            let local = host == &self.local_host;
            let host = host.clone();
            let tx = tx.clone();
            thread::spawn(move || {
                let snapshot = crate::registry_snapshot(&host, local)
                    .unwrap_or_else(|| load_host(host, local));
                let _ = tx.send(snapshot);
            });
        }
        rx
    }

    pub fn preview(&self, key: &SessionKey, lines: usize) -> Result<String> {
        let output = self
            .run_with_timeout(key, &["history", &key.name], Duration::from_secs(6))?
            .context("preview timed out")?;
        if !output.status.success() {
            bail!("{}", concise_error(&output));
        }
        let text = String::from_utf8_lossy(&output.stdout);
        let rows = text.lines().collect::<Vec<_>>();
        let start = rows.len().saturating_sub(lines);
        Ok(rows[start..].join("\n"))
    }

    pub fn attach(&self, key: &SessionKey, launch_pi: bool) -> Result<()> {
        let mut args = vec!["attach", key.name.as_str()];
        if launch_pi {
            // Fish runs Pi after login configuration and stays interactive when Pi exits.
            args.extend(["fish", "-ilC", "pi"]);
        }
        let status = if key.host == self.local_host {
            Command::new("env")
                .args(["ZMX_SESSION_PREFIX=", "zmx"])
                .args(&args)
                .status()
        } else {
            Command::new("ssh")
                .args(ssh_options(true))
                .arg(&key.host)
                .arg(remote_command("zmx", &args))
                .status()
        }
        .with_context(|| format!("could not attach to {}/{}", key.host, key.name))?;
        if !status.success() {
            bail!("attach exited with {status}");
        }
        Ok(())
    }

    pub fn rename(&self, key: &SessionKey, title: &str) -> Result<()> {
        let assignment = format!("title={title}");
        let output = self.run(key, &["set", &key.name, &assignment])?;
        if !output.status.success() {
            bail!("{}", concise_error(&output));
        }
        Ok(())
    }

    pub fn manage(&self, session: &Session, action: &str, target: Option<&str>) -> Result<()> {
        let key = &session.key;
        let mut args = vec![action, &key.name, &session.move_token];
        args.extend(target);
        let command = self.command(key, "zmx-thread", &args);
        let output = output_with_timeout(command, Duration::from_secs(100))?
            .context("Timed out; inspect both hosts")?;
        if !output.status.success() {
            bail!("{}", concise_error(&output));
        }
        Ok(())
    }

    pub fn kill(&self, key: &SessionKey) -> Result<()> {
        let output = self.run(key, &["kill", &key.name])?;
        if !output.status.success() {
            bail!("{}", concise_error(&output));
        }
        Ok(())
    }

    fn run(&self, key: &SessionKey, args: &[&str]) -> Result<Output> {
        self.command(key, "zmx", args)
            .output()
            .with_context(|| format!("could not run zmx on {}", key.host))
    }

    fn run_with_timeout(
        &self,
        key: &SessionKey,
        args: &[&str],
        timeout: Duration,
    ) -> Result<Option<Output>> {
        let command = self.command(key, "zmx", args);
        output_with_timeout(command, timeout)
            .with_context(|| format!("could not run zmx on {}", key.host))
    }

    fn command(&self, key: &SessionKey, program: &str, args: &[&str]) -> Command {
        let mut command = if key.host == self.local_host {
            let mut command = Command::new("env");
            command.args(["ZMX_SESSION_PREFIX=", program]).args(args);
            command
        } else {
            let mut command = Command::new("ssh");
            command
                .args(ssh_options(false))
                .arg(&key.host)
                .arg(remote_command(program, args));
            command
        };
        command.stdin(Stdio::null());
        command
    }
}

fn output_with_timeout(mut command: Command, timeout: Duration) -> Result<Option<Output>> {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn()?;
    let stdout = drain_pipe(
        child
            .stdout
            .take()
            .context("child stdout was not captured")?,
    );
    let stderr = drain_pipe(
        child
            .stderr
            .take()
            .context("child stderr was not captured")?,
    );
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            child.kill()?;
            let _ = child.wait();
            let _ = join_pipe(stdout, "stdout");
            let _ = join_pipe(stderr, "stderr");
            return Ok(None);
        }
        thread::sleep(Duration::from_millis(20));
    };
    Ok(Some(Output {
        status,
        stdout: join_pipe(stdout, "stdout")?,
        stderr: join_pipe(stderr, "stderr")?,
    }))
}

fn drain_pipe(mut pipe: impl Read + Send + 'static) -> JoinHandle<io::Result<Vec<u8>>> {
    thread::spawn(move || {
        let mut output = Vec::new();
        pipe.read_to_end(&mut output)?;
        Ok(output)
    })
}

fn join_pipe(reader: JoinHandle<io::Result<Vec<u8>>>, stream: &'static str) -> Result<Vec<u8>> {
    reader
        .join()
        .map_err(|_| anyhow!("{stream} reader panicked"))?
        .with_context(|| format!("could not read child {stream}"))
}

pub fn load_host(host: String, local: bool) -> HostSnapshot {
    let run = |command: Command| {
        output_with_timeout(command, Duration::from_secs(6))
            .and_then(|out| out.context("discovery timed out"))
    };
    let mut command = if local {
        Command::new("zmx-thread")
    } else {
        Command::new("ssh")
    };
    if local {
        command.arg("list");
    } else {
        command.args(ssh_options(false)).arg(&host)
            .arg("sh -c 'if command -v zmx-thread >/dev/null; then zmx-thread list; else env ZMX_SESSION_PREFIX= zmx list; fi'");
    }
    let output = run(command);
    match output {
        Ok(output) if output.status.success() => HostSnapshot {
            sessions: parse_sessions(&host, &String::from_utf8_lossy(&output.stdout)),
            name: host,
            local,
            state: HostState::Reachable,
        },
        Ok(output) => HostSnapshot {
            sessions: Vec::new(),
            name: host,
            local,
            state: HostState::Unreachable(concise_error(&output)),
        },
        Err(error) => HostSnapshot {
            sessions: Vec::new(),
            name: host,
            local,
            state: HostState::Unreachable(error.to_string()),
        },
    }
}

fn parse_sessions(host: &str, output: &str) -> Vec<Session> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs());
    let mut sessions = output
        .lines()
        .filter_map(|line| parse_session(host, line, now))
        .collect::<Vec<_>>();
    sessions.sort_by(|left, right| {
        state_rank(left.state)
            .cmp(&state_rank(right.state))
            .then_with(|| left.title.to_lowercase().cmp(&right.title.to_lowercase()))
    });
    sessions
}

fn parse_session(host: &str, line: &str, now: u64) -> Option<Session> {
    let fields = session_fields(line).flatten().collect();
    session_from_fields(host, &fields, now)
}

pub(crate) fn session_fields(line: &str) -> impl Iterator<Item = Option<(&str, &str)>> {
    line.trim()
        .trim_start_matches('→')
        .trim()
        .split('\t')
        .map(|field| field.split_once('='))
}

pub(crate) fn session_from_fields(
    host: &str,
    fields: &HashMap<&str, &str>,
    now: u64,
) -> Option<Session> {
    // Older peers can still advertise non-live recovery rows.
    if fields.get("picker") == Some(&"hidden")
        || (fields.contains_key("saved")
            && (fields.get("saved") != Some(&"pending") || !fields.contains_key("pid")))
    {
        return None;
    }
    let name = fields
        .get("name")
        .or_else(|| fields.get("session_name"))?
        .to_string();
    let title = fields
        .get("title")
        .filter(|title| !title.is_empty())
        .map_or_else(|| name.clone(), |title| (*title).to_owned());
    let clients = fields
        .get("clients")
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let heartbeat = fields
        .get("pi_heartbeat")
        .and_then(|value| value.parse::<u64>().ok());
    let fresh = heartbeat.is_some_and(|heartbeat| now.saturating_sub(heartbeat) <= 30);
    let state = if fresh {
        match fields.get("pi_state").copied() {
            Some("waiting") => AgentState::Waiting,
            Some("working") => AgentState::Working,
            _ => AgentState::Idle,
        }
    } else {
        AgentState::Idle
    };
    let count = |label: &str| -> usize {
        fields
            .get(label)
            .filter(|_| fresh)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0)
    };
    let background = count("pi_bg_tasks");
    let subagents = count("pi_subagents");
    let compacting = count("pi_compacting") == 1;
    let active_jobs = background
        .saturating_add(subagents)
        .saturating_add(usize::from(compacting));
    Some(Session {
        background,
        subagents,
        compacting,
        key: SessionKey {
            host: host.to_owned(),
            name,
        },
        title,
        clients,
        pi_pid: fields
            .get("pi_pid")
            .and_then(|s| s.parse().ok())
            .filter(|pid| {
                *pid > 0
                    && heartbeat.is_some_and(|t| t <= now + 5)
                    && matches!(state, AgentState::Working | AgentState::Waiting)
            }),
        chat: None,
        move_token: fields.get("checkpoint").unwrap_or(&"").to_string(),
        state: if fields.get("saved") == Some(&"pending") {
            AgentState::Pending
        } else {
            state
        },
        active_jobs,
    })
}

pub fn state_label(state: AgentState) -> &'static str {
    match state {
        AgentState::Waiting => "waiting",
        AgentState::Working => "working",
        AgentState::Idle => "idle",
        AgentState::Pending => "pending",
    }
}

fn state_rank(state: AgentState) -> u8 {
    match state {
        AgentState::Waiting => 0,
        AgentState::Working => 1,
        AgentState::Idle => 2,
        AgentState::Pending => 3,
    }
}

pub fn ssh_options(tty: bool) -> Vec<&'static str> {
    let mut options = vec![
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=3",
        "-o",
        "ControlMaster=auto",
        "-o",
        "ControlPersist=60",
        "-o",
        "ControlPath=/tmp/zmx-picker-%i-%C",
    ];
    if tty {
        options.push("-t");
    }
    options
}

fn remote_command(program: &str, args: &[&str]) -> String {
    let arguments = args
        .iter()
        .map(|argument| shell_quote(argument))
        .collect::<Vec<_>>()
        .join(" ");
    format!("env ZMX_SESSION_PREFIX= {program} {arguments}")
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn concise_error(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if stderr.is_empty() {
        output.status.to_string()
    } else {
        stderr.lines().next().unwrap_or_default().to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_legacy_recovery_rows() {
        let rows = parse_sessions(
            "test",
            "name=old\tsaved=saved\nname=remote\tsaved=offline\nname=lost\tsaved=pending\nname=live\tpid=42",
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].key.name, "live");
    }

    #[test]
    fn parses_titles_clients_and_fresh_agent_state() {
        let session = parse_session(
            "kikir",
            "  name=demo\tpid=1\tclients=2\ttitle=review\tpi_state=waiting\tpi_heartbeat=100\tpi_subagents=2",
            120,
        )
        .unwrap();
        assert_eq!(session.key.name, "demo");
        assert_eq!(session.title, "review");
        assert_eq!(session.clients, 2);
        assert_eq!(session.state, AgentState::Waiting);
        assert_eq!(session.active_jobs, 2);
    }

    #[test]
    fn only_live_pi_processes_are_bridge_candidates() {
        for (pid, heartbeat, expected) in [
            ("20", 100, Some(20)),
            ("0", 100, None),
            ("bad", 100, None),
            ("20", 89, None),
            ("20", 126, None),
        ] {
            let line =
                format!("name=test\tpi_state=waiting\tpi_pid={pid}\tpi_heartbeat={heartbeat}");
            assert_eq!(parse_session("test", &line, 120).unwrap().pi_pid, expected);
        }
    }

    #[test]
    fn hides_sessions_labelled_for_picker_exclusion() {
        assert!(
            parse_session(
                "nemesis",
                "name=typing-room\tclients=0\tpicker=hidden\trole=typing-room",
                120,
            )
            .is_none()
        );
        assert!(parse_session("nemesis", "name=visible\tclients=0", 120).is_some());
    }

    #[test]
    fn counts_background_tasks_independently_of_subagents() {
        for (subagents, expected) in [("0", 1), ("invalid", 1), ("2", 3)] {
            let line = format!(
                "name=demo\tpi_state=waiting\tpi_heartbeat=100\tpi_bg_tasks=1\tpi_subagents={subagents}"
            );
            assert_eq!(
                parse_session("kikir", &line, 120).unwrap().active_jobs,
                expected
            );
        }
    }

    #[test]
    fn compaction_counts_as_work_only_while_fresh() {
        for (flag, now, expected) in [("1", 120, 1), ("0", 120, 0), ("bad", 120, 0), ("1", 131, 0)]
        {
            let line =
                format!("name=demo\tpi_state=waiting\tpi_heartbeat=100\tpi_compacting={flag}");
            assert_eq!(
                parse_session("kikir", &line, now).unwrap().active_jobs,
                expected
            );
        }
    }

    #[test]
    fn expires_stale_agent_state() {
        let session = parse_session(
            "kikir",
            "name=demo\tpi_state=working\tpi_heartbeat=100\tpi_bg_tasks=1",
            131,
        )
        .unwrap();
        assert_eq!(session.state, AgentState::Idle);
        assert_eq!(session.active_jobs, 0);
    }

    #[test]
    fn quotes_remote_arguments() {
        assert_eq!(shell_quote("a'b"), "'a'\\''b'");
    }

    #[test]
    fn timeout_runner_drains_output_larger_than_a_pipe() {
        let mut command = Command::new("sh");
        command.args(["-c", "dd if=/dev/zero bs=262144 count=1 2>/dev/null"]);
        let output = output_with_timeout(command, Duration::from_secs(5))
            .unwrap()
            .expect("large output command timed out");
        assert!(output.status.success());
        assert_eq!(output.stdout.len(), 262_144);
    }

    #[test]
    fn timeout_runner_stops_slow_commands() {
        let mut command = Command::new("sh");
        command.args(["-c", "sleep 5"]);
        let started = Instant::now();
        let output = output_with_timeout(command, Duration::from_millis(50)).unwrap();
        assert!(output.is_none());
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}

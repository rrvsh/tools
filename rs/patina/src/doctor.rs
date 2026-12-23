use crate::{
    backend::{AgentState, Backend, HostSnapshot, HostState, session_fields, session_from_fields},
    socket, tailnet,
};
use serde_json::Value;
use std::{
    collections::HashMap,
    net::Ipv4Addr,
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    process::Command,
    time::{Instant, timeout_at},
};

const MAX: u64 = 4 << 20;
const LOCAL: &[u8] = b"{\"op\":\"local\"}\n";
const USAGE: &str = "usage: zmx-picker doctor HOST (configured short hostname only)";

// Never format command output, registry errors or arbitrary stderr in a diagnosis.
type Probe<T> = Result<T, String>;

fn safe_name(host: &str) -> bool {
    (1..=63).contains(&host.len())
        && !host.starts_with('-')
        && !host.ends_with('-')
        && host.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        && host.bytes().any(|c| c.is_ascii_alphabetic())
        && !host.to_ascii_lowercase().starts_with("0x")
}

#[tokio::main(flavor = "current_thread")]
pub async fn run() -> i32 {
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut args = std::env::args_os().skip(2);
    let Some(host) = args
        .next()
        .and_then(|arg| arg.into_string().ok())
        .filter(|host| safe_name(host) && args.next().is_none())
    else {
        eprintln!("{USAGE}");
        return 2;
    };
    let hostname = capture(Command::new("hostname").arg("-s"), false, deadline).await;
    let local_name = match hostname {
        Ok(name) if safe_name(name.trim()) => name.trim().to_owned(),
        result => {
            eprintln!(
                "local hostname: unknown ({})",
                result.err().unwrap_or_else(|| "malformed".into())
            );
            return 1;
        }
    };
    let backend = Backend::with_local_host(local_name);
    if !backend.has_host(&host) {
        eprintln!("{USAGE}");
        return 2;
    }
    let local = host == backend.local_host();
    let (mut uptime, mut list) = if local {
        let mut uptime = Command::new("uptime");
        uptime.env("LC_ALL", "C");
        let mut list = Command::new("zmx");
        list.env("ZMX_SESSION_PREFIX", "").arg("list");
        (uptime, list)
    } else {
        (
            ssh(&host, "env LC_ALL=C uptime"),
            ssh(&host, "env ZMX_SESSION_PREFIX= zmx list"),
        )
    };
    let listing = async {
        let rows = capture(&mut list, false, deadline).await;
        // Unrelated probes can outlast a fresh heartbeat's remaining lifetime.
        let listed_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        (rows, listed_at)
    };
    let (up, (rows, listed_at), snapshot, http) = tokio::join!(
        capture(&mut uptime, false, deadline),
        listing,
        registry(&host, local, deadline),
        asset(&host, local, deadline),
    );
    let ssh = if local {
        "not applicable (local)"
    } else if up.is_ok() || rows.is_ok() || snapshot.is_ok() {
        "confirmed (remote command succeeded)"
    } else {
        "not confirmed"
    };
    println!("{host}\nSSH: {ssh}");
    let checks = [
        (
            "uptime",
            up.and_then(|s| duration(&s).ok_or_else(|| "malformed".into())),
        ),
        (
            "direct ZMX",
            rows.and_then(|s| {
                counts(&host, &s, listed_at).ok_or_else(|| "malformed or incomplete listing".into())
            }),
        ),
        ("target registry", snapshot.and_then(|s| chats(&host, &s))),
        ("passive HTTP /style.css (not chat health)", http),
    ];
    let mut code = 0;
    for (label, result) in checks {
        match result {
            Ok(summary) => println!("{label}: {summary}"),
            Err(reason) => {
                println!("{label}: unknown ({reason})");
                code = 1;
            }
        }
    }
    code
}

fn ssh(host: &str, command: &str) -> Command {
    let mut ssh = Command::new("ssh");
    // Retain configured guest aliases, but never start or reuse a shared master.
    ssh.args([
        "-T",
        "-oBatchMode=yes",
        "-oConnectTimeout=3",
        "-oControlPath=none",
        "-oStrictHostKeyChecking=yes",
        "-oUpdateHostKeys=no",
        "-oForwardAgent=no",
        "-oForwardX11=no",
        "-oClearAllForwardings=yes",
        "-oPermitLocalCommand=no",
        "-oProxyCommand=none",
        "--",
        host,
        command,
    ]);
    ssh
}

async fn capture(command: &mut Command, peer: bool, deadline: Instant) -> Probe<String> {
    if Instant::now() >= deadline {
        return Err("timeout".into());
    }
    let mut child = command
        .process_group(0)
        .kill_on_drop(true)
        .stdin(if peer { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "cannot start command")?;
    let result = timeout_at(deadline, async {
        let mut output = Vec::new();
        let mut reader = BufReader::new(child.stdout.take().unwrap().take(MAX + 1));
        if let Some(mut input) = child.stdin.take() {
            // peer cancels on stdin EOF, so hold it open until the response arrives.
            input.write_all(LOCAL).await?;
            reader.read_until(b'\n', &mut output).await?;
        }
        reader.read_to_end(&mut output).await?;
        if output.len() as u64 > MAX {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        Ok::<_, std::io::Error>((child.wait().await?, output))
    })
    .await;
    // Read to EOF before reaping: a grandchild can retain stdout after the leader exits.
    if !matches!(result, Ok(Ok(_)))
        && let Some(pid) = child.id()
    {
        // SAFETY: process_group(0) created a private group with this unreaped child's PID.
        unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
    }
    let (status, output) = result
        .map_err(|_| "timeout")?
        .map_err(|_| "I/O or output limit")?;
    if !status.success() {
        return Err(status.to_string());
    }
    String::from_utf8(output).map_err(|_| "malformed".into())
}

async fn registry(host: &str, local: bool, deadline: Instant) -> Probe<String> {
    if !local {
        return capture(&mut ssh(host, "zmx-pickerd peer"), true, deadline).await;
    }
    timeout_at(deadline, async {
        let mut stream = UnixStream::connect(socket()).await?;
        stream.write_all(LOCAL).await?;
        let mut line = String::new();
        BufReader::new(stream.take(MAX))
            .read_line(&mut line)
            .await?;
        Ok::<_, std::io::Error>(line)
    })
    .await
    .map_err(|_| "timeout")?
    .map_err(|_| "socket unavailable".into())
}

fn chats(host: &str, line: &str) -> Probe<String> {
    let snapshot: HostSnapshot =
        serde_json::from_str(line.strip_suffix('\n').ok_or("incomplete frame")?)
            .map_err(|_| "malformed")?;
    if !snapshot.local || snapshot.name != host {
        return Err("wrong target".into());
    }
    match snapshot.state {
        HostState::Connecting => Err("connecting".into()),
        HostState::Unreachable(_) => Err("discovery unavailable".into()),
        HostState::Reachable => Ok(format!("{} observed chats", snapshot.live_count())),
    }
}

fn counts(host: &str, output: &str, now: u64) -> Option<String> {
    let (mut visible, mut eligible, mut unknown) = (0, 0, 0);
    for line in output.lines() {
        let mut fields = HashMap::new();
        for field in session_fields(line) {
            let (key, value) = field?;
            // Failed probes emit err/status instead of pid. After the structural pid,
            // those same keys can be ordinary user labels on a healthy session.
            if matches!(
                (key, value),
                ("err", _) | ("status", "unreachable" | "cleaning up")
            ) && !fields.contains_key("pid")
            {
                return None;
            }
            if key.is_empty() || fields.insert(key, value).is_some() {
                return None;
            }
        }
        if fields
            .get("name")
            .or_else(|| fields.get("session_name"))?
            .trim()
            .is_empty()
            || fields
                .get("pid")
                .is_some_and(|pid| pid.parse::<u32>().is_err())
            || fields
                .get("clients")
                .is_some_and(|n| n.parse::<usize>().is_err())
        {
            return None;
        }
        let Some(row) = session_from_fields(host, &fields, now) else {
            continue;
        };
        visible += 1;
        if row.state == AgentState::Pending {
            continue;
        }
        if row.pi_pid.is_some() {
            eligible += 1;
        } else if !matches!(fields.get("pi_state"), Some(&"waiting" | &"working"))
            || !fields
                .get("pi_pid")
                .is_some_and(|v| v.parse::<u32>().is_ok_and(|p| p > 0))
            || !fields
                .get("pi_heartbeat")
                .is_some_and(|v| v.parse::<u64>().is_ok())
        {
            unknown += 1;
        }
    }
    let candidates = match (eligible, unknown) {
        (_, 0) => eligible.to_string(),
        (0, _) => "unknown".into(),
        _ => format!("at least {eligible}"),
    };
    Some(format!(
        "{visible} visible sessions; eligible fresh Pi: {candidates}"
    ))
}

fn duration(output: &str) -> Option<String> {
    // Linux and macOS vary in clock, user and load fields. Render only parsed numbers.
    let mut parts = output.split_once(" up ")?.1.split(',').map(str::trim);
    let mut time = parts.next()?;
    let mut minutes: u64 = 0;
    if let Some(days) = time
        .strip_suffix(" days")
        .or_else(|| time.strip_suffix(" day"))
    {
        minutes = days.parse::<u64>().ok()?.checked_mul(1440)?;
        time = parts.next()?;
    }
    let rest = if let Some((h, m)) = time.split_once(':') {
        h.trim()
            .parse::<u64>()
            .ok()?
            .checked_mul(60)?
            .checked_add(m.parse().ok()?)?
    } else {
        let (value, unit) = time.split_once(' ')?;
        let value = value.parse::<u64>().ok()?;
        match unit.trim() {
            "min" | "mins" => value,
            "hr" | "hrs" => value.checked_mul(60)?,
            _ => return None,
        }
    };
    Some(format!("{} min", minutes.checked_add(rest)?))
}

fn address(net: &Value, host: &str, local: bool) -> Option<Ipv4Addr> {
    if net["BackendState"] != "Running" {
        return None;
    }
    let peers = net["Peer"]
        .as_object()
        .into_iter()
        .flat_map(|peers| peers.values());
    let mut matches = std::iter::once((true, &net["Self"]))
        .chain(peers.map(|node| (false, node)))
        .filter(|(_, node)| {
            node["DNSName"]
                .as_str()
                .and_then(|dns| dns.split('.').next())
                .is_some_and(|label| label.eq_ignore_ascii_case(host))
        });
    let (is_self, node) = matches.next()?;
    if is_self != local || matches.next().is_some() {
        return None;
    }
    node["TailscaleIPs"]
        .as_array()?
        .iter()
        .filter_map(|v| v.as_str()?.parse().ok())
        .find(|ip| tailnet(*ip))
}

async fn asset(host: &str, local: bool, deadline: Instant) -> Probe<String> {
    let status = capture(
        Command::new("tailscale").args(["status", "--json"]),
        false,
        deadline,
    )
    .await?;
    let net: Value = serde_json::from_str(&status).map_err(|_| "malformed Tailscale status")?;
    let ip = address(&net, host, local).ok_or("no unique Tailscale destination")?;
    // GET / would wake fleet discovery. Keep the accepted Host while bypassing DNS.
    let code = capture(
        Command::new("curl").args([
            "-q",
            "--silent",
            "--noproxy",
            "*",
            "--max-redirs",
            "0",
            "--output",
            "/dev/null",
            "--write-out",
            "%{http_code}",
            "--resolve",
            &format!("{host}:8444:{ip}"),
            &format!("http://{host}:8444/style.css"),
        ]),
        false,
        deadline,
    )
    .await?;
    match code.parse::<u16>() {
        Ok(200) => Ok("HTTP 200".into()),
        Ok(status @ 100..=599) => Err(format!("HTTP {status}")),
        _ => Err("malformed HTTP status".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn direct_counts_separate_empty_hidden_malformed_and_missing_metadata() {
        let count = |s: &str| counts("target", s, 120);
        for rows in ["", "name=secret\tpicker=hidden\n", "name=x\tsaved=offline"] {
            assert_eq!(
                count(rows).unwrap(),
                "0 visible sessions; eligible fresh Pi: 0"
            );
        }
        for rows in [
            "garbage",
            "name=",
            "name=a\tname=b",
            "pid=1",
            "name=a\tclients=bad",
            "name=a\tpid=bad\terr=Timeout",
            "name=a\terr=Timeout\tstatus=unreachable\tpid=42",
            "name=ok\nbad",
        ] {
            assert!(count(rows).is_none());
        }
        let fresh = "→ name=a\tpid=1\tpi_pid=2\tpi_state=working\tpi_heartbeat=100";
        assert!(count(fresh).unwrap().ends_with("Pi: 1"));
        assert!(
            count(&fresh.replace("100", "80"))
                .unwrap()
                .ends_with("Pi: 0")
        );
        assert!(
            count(&format!("{fresh}\tsaved=pending"))
                .unwrap()
                .ends_with("Pi: 0")
        );
        assert!(
            count(&format!("{fresh}\nname=shell"))
                .unwrap()
                .ends_with("Pi: at least 1")
        );
        for rows in ["name=shell", &fresh.replace("100", "bad")] {
            assert!(count(rows).unwrap().ends_with("Pi: unknown"));
        }
    }

    #[test]
    fn heartbeat_is_fresh_through_thirty_seconds_at_listing_time() {
        let row = "name=demo\tpi_pid=42\tpi_state=waiting\tpi_heartbeat=100";
        assert!(counts("target", row, 130).unwrap().ends_with("Pi: 1"));
        assert!(counts("target", row, 131).unwrap().ends_with("Pi: 0"));
    }

    #[test]
    fn registry_requires_a_complete_local_frame_for_the_target() {
        let frame = json!({"name":"target", "local":true, "state":"Reachable", "sessions":[{
            "key":{"host":"target", "name":"private"}, "title":"private", "clients":0,
            "state":"Waiting", "active_jobs":0, "background":0, "subagents":0,
            "compacting":false, "move_token":"", "chat":"secret"
        }]});
        let line = format!("{frame}\n");
        assert_eq!(chats("target", &line).unwrap(), "1 observed chats");
        assert!(chats("other", &line).is_err());
        assert!(chats("target", line.trim_end()).is_err());
        assert!(chats("target", &line.replace("true", "false")).is_err());
        assert!(chats("target", "{}\n").is_err());
    }

    #[test]
    fn address_requires_unique_tailnet_dns_and_ipv4() {
        let mut status = json!({"BackendState":"Running", "Self":{"DNSName":"here.test.","TailscaleIPs":["100.64.0.1"]},
            "Peer":{"a":{"HostName":"other", "DNSName":"there.test.","TailscaleIPs":["::1","192.168.1.1"]}}});
        assert!(address(&status, "there", false).is_none());
        status["Peer"]["a"]["TailscaleIPs"] = json!(["100.64.0.2"]);
        assert!(address(&status, "other", false).is_none());
        assert!(address(&status, "here", false).is_none());
        assert!(address(&status, "there", true).is_none());
        status["Self"]["DNSName"] = json!("there.test.");
        assert!(address(&status, "there", false).is_none());
    }

    #[test]
    fn uptime_never_echoes_unparsed_fields() {
        assert_eq!(duration(" 2:00PM  up 3 mins, private").unwrap(), "3 min");
        assert_eq!(
            duration("10:00 up 2 days, 1:00, private").unwrap(),
            "2940 min"
        );
        assert!(duration("up private").is_none());
    }

    #[tokio::test]
    async fn deadline_includes_descendant_holding_stdout_after_parent_exit() {
        let start = Instant::now();
        let result = capture(
            Command::new("sh").args(["-c", "sleep 10 & echo done; exit 0"]),
            false,
            start + Duration::from_millis(150),
        )
        .await;
        assert_eq!(result.unwrap_err(), "timeout");
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}

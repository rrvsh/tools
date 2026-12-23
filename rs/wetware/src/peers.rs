use crate::agent::{Message, Snapshot};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{collections::BTreeMap, env, process::Stdio, time::Duration};
use tokio::{io::AsyncWriteExt, process::Command, time::timeout};

pub struct Config {
    pub name: String,
    pub origin: String,
    pub login: Option<String>,
    pub peers: BTreeMap<String, String>,
}

fn label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 63
        && !s.starts_with('-')
        && !s.ends_with('-')
        && s.bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

impl Config {
    pub async fn load() -> Result<Self> {
        let names = env::var("WETWARE_PEERS").unwrap_or_default();
        let mut peers = BTreeMap::new();
        if env::var_os("WETWARE_TAILNET").is_none() {
            ensure!(names.is_empty(), "peers require Tailscale Serve");
            let port = env::var("WETWARE_PORT")
                .unwrap_or_else(|_| "8454".into())
                .parse::<u16>()?;
            let host = Command::new("hostname").arg("-s").output().await?;
            let name = std::str::from_utf8(&host.stdout)?
                .trim()
                .to_ascii_lowercase();
            ensure!(host.status.success() && label(&name), "invalid hostname");
            return Ok(Self {
                name,
                origin: format!("http://127.0.0.1:{port}"),
                login: None,
                peers,
            });
        }
        let result = timeout(
            Duration::from_secs(6),
            Command::new("tailscale")
                .args(["status", "--json"])
                .kill_on_drop(true)
                .output(),
        )
        .await??;
        let net: Value = serde_json::from_slice(&result.stdout)?;
        ensure!(
            result.status.success() && net["BackendState"] == "Running",
            "tailnet unavailable"
        );
        let dns = net["Self"]["DNSName"]
            .as_str()
            .context("no DNS name")?
            .trim_end_matches('.');
        let (name, domain) = dns.split_once('.').context("missing tailnet domain")?;
        ensure!(domain.ends_with(".ts.net") && dns.split('.').all(label));
        let uid = net["Self"]["UserID"].as_u64().context("no owner")?;
        let login = net["User"][uid.to_string()]["LoginName"]
            .as_str()
            .context("no login")?;
        ensure!(!login.is_empty() && uid != 0);
        for peer in names
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != name)
        {
            ensure!(label(peer), "invalid peer");
            peers.insert(peer.to_owned(), format!("https://{peer}.{domain}:8445"));
        }
        // Allow a separate local Serve port during a side-by-side preview.
        let port = env::var("WETWARE_PORT")
            .unwrap_or_else(|_| "8445".into())
            .parse::<u16>()?;
        Ok(Self {
            name: name.into(),
            origin: format!("https://{dns}:{port}"),
            login: Some(login.into()),
            peers,
        })
    }
}

// Only the local-agent endpoint is used between hosts. Never forward a
// browser-supplied URL, redirect, cookie, or identity header to another peer.
pub async fn local(
    origin: &str,
    agent: &str,
    message: Option<&Message>,
    status_only: bool,
) -> Result<Snapshot> {
    let mut curl = Command::new("curl");
    curl.kill_on_drop(true)
        .args([
            "-q",
            "--silent",
            "--fail",
            "--noproxy",
            "*",
            "--max-time",
            "5",
            "--max-filesize",
            "4194304",
        ])
        .arg(format!(
            "{origin}/{}/{agent}",
            if status_only { "status" } else { "local" }
        ))
        .stdout(Stdio::piped())
        .stdin(Stdio::null());
    if message.is_some() {
        curl.args(["--json", "@-", "-H"])
            .arg(format!("Origin: {origin}"))
            .stdin(Stdio::piped());
    }
    let mut child = curl.spawn()?;
    if let Some(m) = message {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&serde_json::to_vec(m)?)
            .await?;
    }
    let output = child.wait_with_output().await?;
    ensure!(output.status.success(), "peer unavailable");
    Ok(serde_json::from_slice(&output.stdout)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn peers_are_single_dns_labels() {
        assert!(label("host-2"));
        for bad in ["", "a.b", "user@host", "bad/path", "-x", "x:8445", "foo\n"] {
            assert!(!label(bad));
        }
    }
}

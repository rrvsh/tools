//! Kikir's private relay owns exactly one Firefox. It never adopts an existing browser.
use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use browse_bidi::BiDiBrowserDriver;
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, RwLock, RwLockReadGuard};
use tokio::time::{sleep, timeout};

use crate::firefox::{self, ProfileState};
use crate::relay::{DriverEntry, Relay};

const START: Duration = Duration::from_secs(25);
const PAUSED: &str =
    "Firefox handoff in progress. Wait for the user to quit just the dedicated Firefox instance, then retry with a new tab.";

#[derive(Default)]
pub(crate) struct ManagedFirefox {
    calls: RwLock<()>,
    session: Mutex<Option<Session>>,
}

struct Session {
    child: Child,
    // No remote debugging while the user is in control.
    automation: Option<Arc<DriverEntry>>,
}

fn launch(profile: &Path, human: Option<&str>) -> Result<Child> {
    ensure!(
        firefox::state(profile) == ProfileState::NotRunning,
        "Dedicated Firefox profile locked or unreadable; not adopting or relaunching it"
    );
    let mut command =
        Command::new(std::env::var_os("OPENCODE_BROWSER_AGENT_FIREFOX").context("Missing Firefox executable")?);
    command.args(["--no-remote", "--profile"]).arg(profile);
    if let Some(page) = human {
        command.arg(page);
    } else {
        // Dropping a cancelled startup must not strand a child holding the profile or a BiDi session.
        command
            .args(["--headless", "--remote-debugging-port", "0"])
            .kill_on_drop(true);
    }
    Ok(command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?)
}

// A stale WebDriverBiDiServer.json may name a different process. Check the lock owner and listener
// before dialing, then the server end of this exact TCP connection before sending even a handshake.
async fn owns_socket(pid: u32, socket: &str) -> Result<bool> {
    let out = Command::new("/usr/sbin/lsof")
        .args(["-nP", "-a", "-p", &pid.to_string(), "-iTCP", "-Fn"])
        .kill_on_drop(true)
        .output()
        .await?;
    Ok(out.status.success()
        && String::from_utf8_lossy(&out.stdout)
            .lines()
            .any(|line| line.strip_prefix('n') == Some(socket)))
}

async fn connect(profile: &Path, child: &mut Child) -> Result<(String, Arc<BiDiBrowserDriver>)> {
    let pid = child.id().context("Firefox exited")?;
    loop {
        sleep(Duration::from_millis(100)).await;
        ensure!(child.try_wait()?.is_none(), "Dedicated Firefox exited before connecting");
        let ProfileState::Listening { url, pid: Some(owner) } = firefox::state(profile) else {
            continue;
        };
        let Some(address) = url.strip_prefix("ws://").and_then(|u| u.strip_suffix("/session")) else {
            continue;
        };
        if pid != owner || !owns_socket(pid, address).await? {
            continue;
        }
        let stream = TcpStream::connect(address).await?;
        let server = format!("{}->{}", stream.peer_addr()?, stream.local_addr()?);
        ensure!(
            owns_socket(pid, &server).await? && child.try_wait()?.is_none(),
            "Firefox socket owner changed"
        );
        let driver = BiDiBrowserDriver::connect_stream(&url, stream).await?;
        return Ok((url, driver));
    }
}

impl ManagedFirefox {
    /// A lease spans the whole tool call, not just browser selection. MCP discovery stays lazy.
    pub async fn acquire(&self, relay: &Arc<Relay>) -> Result<RwLockReadGuard<'_, ()>> {
        let lease = self.calls.try_read().context("Firefox is switching modes; retry later")?;
        let mut session = self.session.lock().await;
        if let Some(current) = session.as_mut() {
            if current.child.try_wait()?.is_none() {
                let Some(entry) = &current.automation else { bail!(PAUSED) };
                ensure!(entry.connected(), "Dedicated Firefox lost its driver; automation paused");
                return Ok(lease);
            }
            *session = None;
        }
        ensure!(
            !relay.is_stopping() && relay.st().drivers.is_empty(),
            "Firefox is stopping; retry shortly"
        );
        let profile = relay.paths.data.join("firefox");
        ensure!(!profile.is_symlink(), "Dedicated profile cannot be a symlink");
        crate::paths::ensure_private_dir(&profile)?;
        ensure!(
            firefox::state(&profile) == ProfileState::NotRunning,
            "Dedicated Firefox profile locked or unreadable"
        );
        let prefs = profile.join("user.js");
        if !prefs.try_exists()? {
            crate::paths::write_private(
                &prefs,
                br#"user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.aboutwelcome.enabled", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("remote.prefs.recommended", false);
user_pref("browser.startup.page", 0);
"#,
            )?;
        }
        let mut child = launch(&profile, None)?;
        // A cold BiDi session can stall between session.new and subscription. It cannot
        // be reused. Reap only our unregistered child and retry once before running any tool.
        let (url, driver) = match timeout(START, connect(&profile, &mut child)).await {
            Ok(result) => result?,
            Err(_) => {
                child.kill().await?;
                ensure!(!relay.is_stopping(), "Relay is stopping");
                child = launch(&profile, None)?;
                timeout(START, connect(&profile, &mut child))
                    .await
                    .context("Timed out starting dedicated Firefox")??
            }
        };
        let version = driver.capabilities()["browserVersion"].as_str().map(str::to_owned);
        let entry = relay
            .register_driver(
                driver,
                firefox::driver_key(&profile),
                "Firefox".into(),
                version,
                Some(url),
                true,
            )
            .await?;
        *session = Some(Session {
            child,
            automation: Some(entry),
        });
        Ok(lease)
    }

    pub async fn shutdown(&self, relay: &Arc<Relay>) {
        let mut session = self.session.lock().await;
        if let Some(Session {
            child,
            automation: Some(entry),
        }) = session.as_mut()
        {
            relay.disconnect_driver(entry, true).await;
            let _ = timeout(Duration::from_secs(8), child.wait()).await;
        }
    }

    pub async fn transition(&self, relay: &Arc<Relay>, human: Option<i64>, approved_origin: Option<&str>) -> Result<()> {
        let _exclusive = self.calls.try_write().context("Browse has active calls; retry when idle")?;
        let mut session = self.session.lock().await;
        let current = session.as_mut().context("No managed Firefox running")?;
        let Some(entry) = &current.automation else { bail!(PAUSED) };
        ensure!(entry.connected(), "Firefox disconnected");
        let target = || -> Result<Option<String>> {
            let st = relay.st();
            ensure!(
                !st.busy() && st.handoffs.is_empty(),
                "Browse is busy; finish calls, captures and recordings first"
            );
            ensure!(
                st.tabs.len() == usize::from(human.is_some()),
                "Other tabs exist; coordinate with their owners before switching"
            );
            human
                .map(|id| {
                    st.tabs
                        .get(&id)
                        .filter(|t| !t.closing && t.link_key == entry.key)
                        .map(|t| t.url.clone())
                        .context("Expected your numeric Firefox tab id")
                })
                .transpose()
        };
        let before = target()?;
        let page = match (&before, approved_origin) {
            (Some(url), Some(origin)) if public_origin(url, origin).await => origin,
            _ => "about:blank",
        };
        // DNS can take time. Recheck the tab set and background work after the await.
        ensure!(entry.connected() && target()? == before, "Firefox changed during handoff");
        // Quit via BiDi, not by application name. Never force quit on a handoff timeout.
        relay.disconnect_driver(entry, true).await;
        timeout(START, current.child.wait())
            .await
            .context("Dedicated Firefox did not quit; automation paused")??;
        *session = None;
        if human.is_some() {
            let profile = relay.paths.data.join("firefox");
            let child = launch(&profile, Some(page))?;
            // Even a cancelled handoff cannot release the pause while the headed child lives.
            let headed = session.insert(Session { child, automation: None });
            timeout(START, async {
                loop {
                    ensure!(headed.child.try_wait()?.is_none(), "Dedicated Firefox exited during handoff");
                    if let ProfileState::RunningNoBidi { pid: Some(pid) } = firefox::state(&profile)
                        && headed.child.id() == Some(pid)
                    {
                        return Ok::<_, anyhow::Error>(());
                    }
                    sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .context("Cannot verify dedicated Firefox handoff; automation paused")??;
        }
        Ok(())
    }
}

// Only pass an explicitly approved, matching public origin to Firefox. Never put the tab's
// URL (which can contain login tokens) in argv, logs or a temporary handoff file.
async fn public_origin(current: &str, approved: &str) -> bool {
    let Ok(url) = url::Url::parse(current) else {
        return false;
    };
    let Some(host) = url.domain() else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || !host.contains('.')
        || crate::domain::is_private_host(host)
        || url.origin().ascii_serialization() != approved
    {
        return false;
    }
    let lookup = tokio::net::lookup_host((host, 0));
    let Ok(Ok(addresses)) = timeout(Duration::from_secs(2), lookup).await else {
        return false;
    };
    let mut addresses = addresses.peekable();
    addresses.peek().is_some() && addresses.all(|a| !crate::domain::is_private_address(&a.ip().to_string()))
}

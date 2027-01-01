use super::*;
use std::{io::Write, os::unix::fs::DirBuilderExt};

fn enabled(a: &Peer) -> bool {
    cfg!(target_os = "linux")
        && env::var("WETWARE_VOICE").as_deref() == Ok("1")
        && a.origins[0].starts_with("https://nemesis.")
}

fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn directory(a: &Peer) -> PathBuf {
    env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| a.home.join(".local/state"))
        .join("pi-voice")
}

pub async fn check(a: &Peer, id: &str, live: &V) -> Result<(), Status> {
    if !enabled(a) {
        return Err(Status::FORBIDDEN);
    }
    if !valid_id(id)
        || live["terminal"] != format!("ww-{id}")
        || live["runtime"].as_str().is_none_or(str::is_empty)
    {
        return Err(Status::CONFLICT);
    }
    let runtime = env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or(Status::SERVICE_UNAVAILABLE)?;
    // Connect and immediately close: never send a call request to the agent.
    let socket = runtime.join("pi-voice").join(id).join("agent.sock");
    timeout(Duration::from_secs(1), UnixStream::connect(socket))
        .await
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    // Pi does not persist a newly opened thread until its first message.
    let registered: bool = db(&a.root)
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id=?)",
            [id],
            |row| row.get(0),
        )
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    if !registered || !matches!(sessions::saved_history(a, id).await, Ok(Some(_))) {
        return Err(Status::CONFLICT);
    }
    Ok(())
}

pub fn select(a: &Peer, id: &str) -> Result<()> {
    let dir = directory(a);
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    ensure!(dir.symlink_metadata()?.is_dir());
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    let temp = dir.join(format!(".target-{}", token()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temp)?;
    let result = file
        .write_all(id.as_bytes())
        .and_then(|()| fs::rename(&temp, dir.join("target")));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    Ok(result?)
}

pub async fn resume(a: &App) -> Result<()> {
    if !enabled(a) {
        return Ok(());
    }
    // Claim startup even with no target: a later selection and deliberate stop
    // must survive peer service restarts until the next machine boot.
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let marker = a.root.join("voice-boot");
    if marker.try_exists()? && fs::read_to_string(&marker)? == boot {
        return Ok(());
    }
    fs::write(marker, boot)?;
    let target = directory(a).join("target");
    if !target.try_exists()? {
        return Ok(());
    }
    let id = fs::read_to_string(target)?;
    ensure!(valid_id(&id), "invalid voice target");
    let name: String =
        db(&a.root)?.query_row("SELECT name FROM sessions WHERE id=?", [&id], |r| r.get(0))?;
    let request = json!({"request":token(),"name":name,"resume":id});
    let response = sessions::create(State(a.clone()), Json(request))
        .await
        .map_err(|status| anyhow::anyhow!("{status}"))?;
    ensure!(response.status().is_success(), "{}", response.status());
    Ok(())
}

use super::*;
use axum::response::sse::{Event, KeepAlive, Sse};
use std::os::fd::{AsRawFd, FromRawFd};
use std::process::Stdio;
use tokio::process::Command;

async fn call(path: &FilePath, request: &V) -> Result<V> {
    timeout(Duration::from_secs(4), async {
        let mut stream = UnixStream::connect(path).await?;
        stream.write_all(format!("{request}\n").as_bytes()).await?;
        let stream_pid = stream.peer_cred()?.pid();
        let mut reply = String::new();
        BufReader::new(stream.take(32 * 1024 * 1024))
            .read_line(&mut reply)
            .await?;
        let mut reply: V = serde_json::from_str(&reply)?;
        // Authenticate process identity with the socket, not the payload.
        if request["op"] == "status"
            && let Some(pid) = stream_pid
        {
            reply["pid"] = json!(pid);
        }
        Ok(reply)
    })
    .await?
}
async fn runtimes(a: &Peer) -> Result<Vec<(PathBuf, V)>> {
    let mut checks = tokio::task::JoinSet::new();
    for item in fs::read_dir(&a.root)? {
        let path = item?.path();
        if path.extension().is_some_and(|s| s == "pi") {
            checks.spawn(async move {
                let value = call(&path, &json!({"op":"status"})).await;
                (path, value)
            });
        }
    }
    let mut live = vec![];
    while let Some(done) = checks.join_next().await {
        let (path, r) = done?;
        match r {
            Ok(v) => live.push((path, v)),
            Err(e)
                if e.downcast_ref::<std::io::Error>().is_some_and(|io| {
                    matches!(
                        io.kind(),
                        std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::NotFound
                    )
                }) => {}
            Err(e) => return Err(e),
        }
    }
    Ok(live)
}
pub(super) async fn unique(a: &Peer, id: &str) -> Result<(PathBuf, V), Status> {
    let live = runtimes(a).await.map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    if discovery::writer_ids(a, &live)
        .await
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?
        .contains(id)
    {
        return Err(Status::CONFLICT);
    }
    let mut all = live.into_iter().filter(|(_, v)| v["id"] == id);
    let first = all.next().ok_or(Status::NOT_FOUND)?;
    if all.next().is_some() {
        return Err(Status::CONFLICT);
    }
    Ok(first)
}
pub async fn list(State(a): State<App>) -> Result<Json<V>, Status> {
    let live = runtimes(&a)
        .await
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    let writers = discovery::writer_ids(&a, &live)
        .await
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    let mut rows = vec![];
    for (_, mut item) in live.iter().cloned() {
        item["conflict"] = json!(
            item["id"].as_str().is_some_and(|id| writers.contains(id))
                || live
                    .iter()
                    .filter(|(_, other)| other["id"] == item["id"])
                    .count()
                    > 1
        );
        rows.push(item);
    }
    rows.sort_by_key(|row| row["pid"].as_u64());
    let conn = db(&a.root).map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    let mut stmt = conn
        .prepare("SELECT id,name FROM sessions ORDER BY rowid DESC")
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    for (id, name) in stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?
        .flatten()
    {
        if let Some(v) = rows.iter_mut().find(|v| v["id"] == id) {
            if v["name"].as_str().unwrap_or_default().is_empty() {
                v["name"] = json!(name)
            }
        } else if !writers.contains(&id) {
            rows.push(json!({"id":id,"name":name,"state":"saved"}))
        }
    }
    Ok(Json(json!({"origins":a.origins,"sessions":rows})))
}

pub async fn snapshot(
    State(a): State<App>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<V>, Status> {
    let (p, _) = unique(&a, &id).await?;
    call(&p, &json!({"op":"snapshot","before":q.get("before")}))
        .await
        .map(Json)
        .map_err(|_| Status::SERVICE_UNAVAILABLE)
}
pub async fn events(State(a): State<App>, Path(id): Path<String>) -> Result<Response, Status> {
    let (p, _) = unique(&a, &id).await?;
    let mut sock = UnixStream::connect(p)
        .await
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    sock.write_all(b"{\"op\":\"watch\"}\n")
        .await
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    let stream =
        futures_util::stream::unfold(BufReader::new(sock).lines(), |mut lines| async move {
            let line = lines.next_line().await.ok()??;
            Some((
                Ok::<_, std::convert::Infallible>(Event::default().data(line)),
                lines,
            ))
        });
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}

pub async fn receipt(State(a): State<App>, Path(id): Path<String>) -> Result<Json<V>, Status> {
    let v = db(&a.root)
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?
        .query_row("SELECT result FROM receipts WHERE id=?", [id], |r| {
            r.get::<_, String>(0)
        })
        .map_err(|_| Status::NOT_FOUND)?;
    Ok(Json(
        serde_json::from_str(&v).map_err(|_| Status::INTERNAL_SERVER_ERROR)?,
    ))
}

pub async fn command(
    State(a): State<App>,
    Path(id): Path<String>,
    Json(mut c): Json<V>,
) -> Result<Response, Status> {
    let _guard = a.gate.lock().await;
    let request = c["request"]
        .as_str()
        .filter(|v| valid(v))
        .ok_or(Status::BAD_REQUEST)?
        .to_owned();
    let body = c.to_string();
    let conn = db(&a.root).map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    let prior = conn
        .query_row(
            "SELECT session,body,result FROM receipts WHERE id=?",
            [&request],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    if let Some((session, old, result)) = prior {
        if session != id || old != body {
            return Err(Status::CONFLICT);
        }
        let val: V = serde_json::from_str(&result).map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
        return Ok(Json(val).into_response());
    }
    let (socket, live) = unique(&a, &id).await?;
    if live["runtime"] != c["runtime"] {
        return Err(Status::CONFLICT);
    }
    let op = c["op"].as_str().unwrap_or("").to_owned();
    if op == "useForCalls" {
        voice::check(&a, &id, &live).await?;
    } else if !matches!(op.as_str(), "send" | "rename" | "stop" | "abort") {
        return Err(Status::BAD_REQUEST);
    }
    if op == "rename" {
        let name = c["text"]
            .as_str()
            .filter(|v| valid(v))
            .ok_or(Status::BAD_REQUEST)?;
        if runtimes(&a)
            .await
            .map_err(|_| Status::SERVICE_UNAVAILABLE)?
            .iter()
            .any(|(_, v)| v["name"] == name && v["id"] != id)
        {
            return Err(Status::CONFLICT);
        }
    }
    conn.execute(
        "INSERT INTO receipts VALUES(?,?,?,?)",
        params![request, id, body, r#"{"state":"uncertain"}"#],
    )
    .map_err(|_| Status::CONFLICT)?;
    c["session"] = json!(id);
    let reply = if op == "useForCalls" {
        voice::select(&a, &id).map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
        json!({"state":"accepted"})
    } else {
        call(&socket, &c)
            .await
            .map_err(|_| Status::SERVICE_UNAVAILABLE)?
    };
    conn.execute(
        "UPDATE receipts SET result=? WHERE id=?",
        params![reply.to_string(), request],
    )
    .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    if reply["state"] == "rejected" {
        return Ok((Status::CONFLICT, Json(reply)).into_response());
    }
    if op == "rename" {
        conn.execute(
            "UPDATE sessions SET name=? WHERE id=?",
            params![c["text"].as_str(), id],
        )
        .map_err(|_| Status::CONFLICT)?;
    }
    Ok((Status::ACCEPTED, Json(reply)).into_response())
}

pub async fn create(State(a): State<App>, Json(c): Json<V>) -> Result<Response, Status> {
    let _guard = a.gate.lock().await;
    let name = c["name"]
        .as_str()
        .filter(|v| valid(v))
        .ok_or(Status::BAD_REQUEST)?;
    let request = c["request"]
        .as_str()
        .filter(|v| valid(v))
        .ok_or(Status::BAD_REQUEST)?;
    let conn = db(&a.root).map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    let prior = conn
        .query_row(
            "SELECT id,name FROM sessions WHERE creation=?",
            [request],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    if let Some((id, n)) = prior {
        if n != name {
            return Err(Status::CONFLICT);
        }
        return Ok(Json(json!({"id":id})).into_response());
    }
    let id = if let Some(id) = c["resume"].as_str() {
        if !valid(id)
            || !conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE name=? AND id=?)",
                    params![name, id],
                    |r| r.get::<_, bool>(0),
                )
                .unwrap_or(false)
        {
            return Err(Status::CONFLICT);
        }
        id.to_owned()
    } else {
        token()
    };
    let live = runtimes(&a)
        .await
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    if live.iter().any(|(_, r)| r["id"] == id || r["name"] == name)
        || discovery::writer_ids(&a, &live)
            .await
            .map_err(|_| Status::SERVICE_UNAVAILABLE)?
            .contains(&id)
    {
        return Err(Status::CONFLICT);
    }
    if c["resume"].is_null() {
        conn.execute(
            "INSERT INTO sessions VALUES(?,?,?)",
            params![id, name, request],
        )
        .map_err(|_| Status::CONFLICT)?;
    }
    if let Err(e) = launch(&a, &id, name, !c["resume"].is_null()).await {
        eprintln!("launch failed: {e}");
        return Ok(failure(
            Status::SERVICE_UNAVAILABLE,
            "could not launch; refresh before resuming",
        ));
    }
    Ok((Status::ACCEPTED, Json(json!({"id":id}))).into_response())
}

pub(super) async fn saved_history(a: &Peer, id: &str) -> Result<Option<PathBuf>> {
    let sessions = a.root.join("sessions");
    fs::create_dir_all(&sessions)?;
    let mut saved = None;
    for item in fs::read_dir(&sessions)? {
        let item = item?;
        if item
            .file_name()
            .to_string_lossy()
            .ends_with(&format!("_{id}.jsonl"))
        {
            ensure!(
                saved.is_none() && item.file_type()?.is_file(),
                "ambiguous history"
            );
            let mut header = String::new();
            BufReader::new(tokio::fs::File::open(item.path()).await?)
                .read_line(&mut header)
                .await?;
            let header: V = serde_json::from_str(&header)?;
            ensure!(header["id"] == id && header["type"] == "session");
            saved = Some(item.path());
        }
    }
    Ok(saved)
}

async fn launch(a: &Peer, id: &str, name: &str, resume: bool) -> Result<()> {
    let sessions = a.root.join("sessions");
    let saved = saved_history(a, id).await?;
    ensure!(
        saved.is_some() == resume,
        "history does not match requested launch mode"
    );
    // ZMX needs a TTY for the attaching client, not for the lifetime of the peer.
    let mut master = -1;
    let mut slave = -1;
    let mut size = libc::winsize {
        ws_row: 40,
        ws_col: 120,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: openpty initializes both distinct descriptors on success. Each is owned once.
    let (master, slave) = unsafe {
        if libc::openpty(
            &raw mut master,
            &raw mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &raw mut size,
        ) != 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        let pair = (fs::File::from_raw_fd(master), fs::File::from_raw_fd(slave));
        for fd in [pair.0.as_raw_fd(), pair.1.as_raw_fd()] {
            if libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) < 0 {
                return Err(std::io::Error::last_os_error().into());
            }
        }
        pair
    };
    let mut cmd = Command::new("zmx");
    cmd.current_dir(&a.home)
        .env_remove("ZMX_SESSION")
        .env_remove("ZMX_DIR")
        .env("ZMX_SESSION_PREFIX", "")
        .env("TERM", "xterm-256color")
        .env("WW_START_NAME", name)
        .env("WW_EXPECT", id)
        .args(["attach", &format!("ww-{id}")])
        .arg(env::current_exe()?)
        .arg("writer");
    if let Some(p) = saved {
        cmd.arg("--session").arg(p);
    } else {
        cmd.args(["--session-id", id]);
    }
    let mut child = cmd
        .arg("--session-dir")
        .arg(sessions)
        .stdin(slave.try_clone()?)
        .stdout(slave.try_clone()?)
        .stderr(Stdio::from(slave))
        .spawn()?;
    tokio::time::sleep(Duration::from_millis(900)).await;
    drop(master);
    if timeout(Duration::from_secs(2), child.wait()).await.is_err() {
        child.kill().await?;
    }
    Ok(())
}

use anyhow::{Result, ensure};
use axum::{
    Json, Router,
    body::Body,
    extract::{Path, Query, Request, State},
    http::{HeaderMap, StatusCode as Status, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value as V, json};
use std::{
    collections::HashMap,
    env, fs,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::{Path as FilePath, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    time::timeout,
};
use tokio_util::io::ReaderStream;
mod discovery;
mod sessions;
mod voice;
struct Peer {
    home: PathBuf,
    root: PathBuf,
    assets: PathBuf,
    origins: Vec<String>,
    gate: tokio::sync::Mutex<()>,
}
type App = Arc<Peer>;
fn db(root: &FilePath) -> Result<Connection> {
    let db = Connection::open(root.join("state.sqlite"))?;
    db.busy_timeout(Duration::from_secs(3))?;
    Ok(db)
}
fn token() -> String {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).expect("system entropy");
    format!("{:032x}", u128::from_be_bytes(bytes))
}
fn valid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}
fn failure(s: Status, msg: &str) -> Response {
    (s, Json(json!({"error":msg}))).into_response()
}
async fn guard(State(app): State<App>, req: Request, next: Next) -> Response {
    let h = req.headers();
    let origin = h.get(header::ORIGIN).cloned();
    let own = &app.origins[0];
    // Serve rewrites Host to localhost on the private Unix transport. Browser
    // origins must still match the exact configured peer, including the port.
    let proxy = h.get(header::HOST).is_some_and(|v| v == "localhost");
    let internal = proxy && origin.is_none() && !h.contains_key("x-forwarded-for");
    if !proxy && !h.get(header::HOST).is_some_and(|v| v == &own[8..]) {
        return Status::FORBIDDEN.into_response();
    }
    if let Some(o) = &origin
        && !app.origins.iter().any(|x| o == x.as_str())
    {
        return Status::FORBIDDEN.into_response();
    }
    let api = req.uri().path().starts_with("/v1/");
    let options = req.method() == "OPTIONS";
    if api
        && !options
        && (!h.get("x-wetware").is_some_and(|v| v == "5")
            || (!internal && req.method() != "GET" && origin.is_none()))
    {
        return Status::FORBIDDEN.into_response();
    }
    let mut res = if options {
        Status::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let h = res.headers_mut();
    if let Some(o) = origin {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, o);
        h.insert(header::VARY, "Origin".parse().unwrap());
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            "GET,POST,PUT,OPTIONS".parse().unwrap(),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "X-Wetware,Content-Type,Range".parse().unwrap(),
        );
        h.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Range,ETag".parse().unwrap(),
        );
    }
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    h.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    h.insert(header::CONTENT_SECURITY_POLICY,if api{"default-src 'none'; sandbox; frame-ancestors 'none'"}else{"default-src 'self'; script-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; frame-src blob:; connect-src 'self' https://*.tail26e972.ts.net:8452 https://nemesis.tail26e972.ts.net:8455; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"}.parse().unwrap());
    res
}
async fn asset(State(a): State<App>, req: Request) -> Response {
    let name = match req.uri().path() {
        "/" => "index.html",
        path => path.trim_start_matches('/'),
    };
    if name.contains('/')
        || name.starts_with('.')
        || !matches!(
            name.rsplit('.').next(),
            Some("js" | "css" | "ttf" | "html" | "webmanifest" | "svg")
        )
    {
        return Status::NOT_FOUND.into_response();
    }
    match tokio::fs::read(a.assets.join(name)).await {
        Ok(bytes) => (
            [(
                header::CONTENT_TYPE,
                mime_guess::from_path(name)
                    .first_or_octet_stream()
                    .to_string(),
            )],
            bytes,
        )
            .into_response(),
        Err(_) => Status::NOT_FOUND.into_response(),
    }
}
fn extent(s: &str, size: u64) -> Option<(u64, u64)> {
    let (l, r) = s.strip_prefix("bytes=")?.split_once('-')?;
    let first = if l.is_empty() {
        size.saturating_sub(r.parse().ok()?)
    } else {
        l.parse().ok()?
    };
    let last = if l.is_empty() || r.is_empty() {
        size.checked_sub(1)?
    } else {
        r.parse::<u64>().ok()?.min(size.checked_sub(1)?)
    };
    (first <= last).then_some((first, last))
}
async fn file(
    State(_app): State<App>,
    Query(q): Query<HashMap<String, String>>,
    h: HeaderMap,
) -> Result<Response, Status> {
    let path = FilePath::new(q.get("path").ok_or(Status::BAD_REQUEST)?);
    if !path.is_absolute() {
        return Err(Status::BAD_REQUEST);
    }
    let mut f = tokio::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(path)
        .await
        .map_err(|_| Status::NOT_FOUND)?;
    let meta = f.metadata().await.map_err(|_| Status::NOT_FOUND)?;
    if !meta.is_file() {
        return Err(Status::NOT_FOUND);
    }
    // Never serve the voice key, pairing code or a provisioning temp file.
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        let opened = fs::read_link(format!("/proc/self/fd/{}", f.as_raw_fd()))
            .map_err(|_| Status::NOT_FOUND)?;
        let runtime = env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
        if [
            Some(voice::directory(&_app)),
            runtime.map(|p| p.join("pi-voice")),
        ]
        .into_iter()
        .flatten()
        .any(|dir| {
            opened.starts_with(&dir) || dir.canonicalize().is_ok_and(|p| opened.starts_with(p))
        }) {
            return Err(Status::NOT_FOUND);
        }
    }
    let size = meta.len();
    let mut b = Response::builder()
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::CONTENT_TYPE,
            mime_guess::from_path(path).first_or_octet_stream().as_ref(),
        )
        .header(header::CONTENT_DISPOSITION, "attachment");
    if let Ok(time) = meta.modified().and_then(|t| {
        t.duration_since(std::time::UNIX_EPOCH)
            .map_err(std::io::Error::other)
    }) {
        b = b.header(header::ETAG, format!("W/\"{size}-{}\"", time.as_nanos()))
    }
    let length = if let Some(range) = h.get(header::RANGE) {
        let Some((l, r)) = extent(range.to_str().unwrap_or(""), size) else {
            return Ok(b
                .status(416)
                .header(header::CONTENT_RANGE, format!("bytes */{size}"))
                .body(Body::empty())
                .unwrap());
        };
        f.seek(std::io::SeekFrom::Start(l))
            .await
            .map_err(|_| Status::NOT_FOUND)?;
        b = b
            .status(206)
            .header(header::CONTENT_RANGE, format!("bytes {l}-{r}/{size}"));
        r - l + 1
    } else {
        size
    };
    Ok(b.header(header::CONTENT_LENGTH, length)
        .body(Body::from_stream(ReaderStream::new(f.take(length))))
        .unwrap())
}
async fn document(
    State(a): State<App>,
    Path(id): Path<String>,
    method: axum::http::Method,
    Query(query): Query<HashMap<String, String>>,
    body: Option<Json<V>>,
) -> Result<Json<V>, Status> {
    if (method == axum::http::Method::PUT) != body.is_some() || !valid(&id) {
        return Err(Status::BAD_REQUEST);
    }
    if let Some(runtime) = query.get("runtime") {
        let (_, peer) = sessions::unique(&a, &id).await?;
        if peer["runtime"] != runtime.as_str() {
            return Err(Status::CONFLICT);
        }
    }
    let mut conn = db(&a.root).map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| Status::SERVICE_UNAVAILABLE)?;
    let old = tx
        .query_row("SELECT data FROM docs WHERE id=?", [&id], |r| {
            r.get::<_, String>(0)
        })
        .optional()
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    let mut data = serde_json::from_str::<V>(old.as_deref().unwrap_or("{\"revision\":0}"))
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    if let Some(Json(mut edit)) = body {
        if edit["revision"] != data["revision"] {
            return Err(Status::CONFLICT);
        }
        edit["revision"] = json!(data["revision"].as_u64().unwrap_or_default() + 1);
        data = edit;
        tx.execute(
            "INSERT OR REPLACE INTO docs VALUES(?,?)",
            params![id, data.to_string()],
        )
        .map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
        tx.commit().map_err(|_| Status::INTERNAL_SERVER_ERROR)?;
    }
    // Discovery checks every 15 seconds. Do not transfer unchanged bundles
    // or their rollback copies on the active thread's refresh path.
    if method == axum::http::Method::GET && query.contains_key("since") {
        if query["since"] == data["revision"].to_string() {
            return Ok(Json(json!({ "revision": data["revision"] })));
        }
        return Ok(Json(json!({
            "revision": data["revision"], "css": data["css"], "source": data["source"]
        })));
    }
    Ok(Json(data))
}
#[tokio::main]
async fn main() -> Result<()> {
    let home = PathBuf::from(env::var("HOME")?);
    let root = home.join(".local/state/wetware-v05");
    fs::create_dir_all(&root)?;
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
    // The writer guard lives inside the terminal, outlasting peer service upgrades.
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("writer")) {
        let id = env::var("WW_EXPECT")?;
        ensure!(valid(&id));
        let guard = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(root.join(format!("writer-{id}.lock")))?;
        guard.try_lock()?;
        let result = std::process::Command::new("pi")
            .args(env::args_os().skip(2))
            .status()?;
        ensure!(result.success(), "Pi exited with {result}");
        return Ok(());
    }
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(root.join("peer.lock"))?;
    lock.try_lock()?;
    let sock = root.join("web.sock");
    if sock.exists() {
        fs::remove_file(&sock)?
    }
    let listener = UnixListener::bind(&sock)?;
    db(&root)?.execute_batch("CREATE TABLE IF NOT EXISTS docs(id TEXT PRIMARY KEY,data TEXT NOT NULL);CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL, creation TEXT UNIQUE NOT NULL);CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,session TEXT NOT NULL,body TEXT NOT NULL,result TEXT NOT NULL);")?;
    let assets = PathBuf::from(env::var("WETWARE_CLIENT")?);
    let origins: Vec<_> = env::var("WETWARE_ORIGINS")?
        .split(',')
        .map(String::from)
        .collect();
    ensure!(
        origins
            .iter()
            .all(|x| x.starts_with("https://") && x.len() > 8)
    );
    let a = Arc::new(Peer {
        home,
        root,
        assets,
        origins,
        gate: tokio::sync::Mutex::new(()),
    });
    if let Err(e) = voice::resume(&a).await {
        eprintln!("voice session not resumed: {e}");
    }
    let app = Router::new()
        .route("/v1/sessions", get(sessions::list).post(sessions::create))
        .route("/v1/sessions/{id}/snapshot", get(sessions::snapshot))
        .route("/v1/sessions/{id}/events", get(sessions::events))
        .route("/v1/sessions/{id}/commands", post(sessions::command))
        .route("/v1/requests/{id}", get(sessions::receipt))
        .route("/v1/threads/{id}", get(document).put(document))
        .route("/v1/files", get(file))
        .fallback(get(asset))
        .layer(middleware::from_fn_with_state(a.clone(), guard))
        .with_state(a);
    axum::serve(listener, app).await?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ranges() {
        assert_eq!(extent("bytes=-7", 5), Some((0, 4)));
        assert_eq!(extent("bytes=3-", 5), Some((3, 4)));
        for r in ["bytes=3-2", "bytes=5-", "bytes=1-3,4-5", "bytes=-0"] {
            assert!(extent(r, 5).is_none())
        }
    }
}

use crate::daemon::{self, Registry};
use anyhow::{Context, Result, ensure};
use askama::Template;
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, Query, Request, State},
    http::{Method, StatusCode, header},
    middleware::{self, Next},
    response::{
        Html, IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::{get, post},
};
use futures_util::stream;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::os::unix::fs::FileTypeExt;
use std::{
    collections::HashMap,
    convert::Infallible,
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::watch,
    time::{interval, timeout},
};
use zmx_picker::{
    backend::{CreationError, HostSnapshot, HostState},
    tailnet,
};

#[derive(Template)]
#[template(path = "index.html")]
struct Index<'a> {
    name: &'a str,
    sidebar: String,
    sites: String,
    media: String,
    apps: String,
}

#[derive(Template)]
#[template(path = "sidebar.html")]
struct Sidebar<'a> {
    hosts: &'a [HostSnapshot],
}

#[derive(Template)]
#[template(path = "chat.html")]
struct Chat<'a> {
    id: &'a str,
    host: &'a str,
    title: &'a str,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Turn {
    label: String,
    text: String,
    id: String,
    start: u64,
    end: u64,
    tool: bool,
    pending: bool,
    failed: bool,
}

impl Turn {
    fn markdown(&self) -> String {
        crate::streaming::render(&self.text, false)
    }
}

#[derive(Template, Deserialize)]
#[template(path = "messages.html")]
struct History {
    #[serde(default)]
    files: Value,
    #[serde(skip)]
    origin: String,
    messages: Vec<Turn>,
    more: bool,
}

#[derive(Clone, Default, Serialize)]
struct Frame {
    revision: u64,
    busy: bool,
    queue: Value,
    preview: String,
    preview_files: Value,
    preview_origin: String,
    #[serde(skip_serializing_if = "Value::is_null")]
    surface: Value,
    #[serde(skip)]
    html: Arc<String>,
}

type Subscriptions = Arc<Mutex<HashMap<(String, u16), watch::Receiver<Frame>>>>;
#[derive(Clone)]
struct Web {
    registry: Registry,
    settings: crate::settings::Store,
    tls_domain: Option<String>,
    site_domain: Option<String>,
    frames: String,
    media: String,
    chats: Subscriptions,
}

impl Web {
    fn locate(&self, id: &str) -> Option<HostSnapshot> {
        self.registry
            .hosts
            .borrow()
            .iter()
            .find(|h| h.sessions.iter().any(|s| s.chat.as_deref() == Some(id)))
            .cloned()
    }

    fn subscribe(&self, id: String, count: u16) -> Option<watch::Receiver<Frame>> {
        let host = self.locate(&id)?;
        let conversation = host
            .sessions
            .iter()
            .find(|session| session.chat.as_deref() == Some(&id))?
            .conversation
            .clone();
        let mut chats = self.chats.lock().unwrap();
        let key = (id.clone(), count);
        if let Some(rx) = chats.get(&key) {
            let mut rx = rx.clone();
            if !rx.borrow().html.is_empty() {
                rx.mark_changed();
            }
            return Some(rx);
        }
        let (tx, rx) = watch::channel(Frame {
            busy: true,
            ..Default::default()
        });
        chats.insert(key.clone(), rx.clone());
        let active = self.chats.clone();
        let site_origin = self
            .site_domain
            .as_ref()
            .map(|domain| format!("https://{}.{domain}:8446", host.name));
        #[cfg(test)]
        let site_origin = if self.frames == "http://127.0.0.1:18449" {
            Some(self.frames.clone())
        } else {
            site_origin
        };
        let origin = match &self.tls_domain {
            Some(domain) => format!("https://{}.{domain}:8445", host.name),
            None => format!("http://{}:8444", host.name),
        };
        tokio::spawn(async move {
            let run = async {
                let (mut pipe, mut data) =
                    daemon::open(&host, &json!({"op":"watch","runtime":id,"count":count})).await?;
                loop {
                    for field in ["files", "preview_files"] {
                        if let Some(files) = data.get_mut(field).and_then(Value::as_object_mut) {
                            for file in files.values_mut() {
                                if let (Some(base), Some(url)) =
                                    (&site_origin, file["site"].as_str())
                                    && url.starts_with("/site/")
                                {
                                    file["preview"] = json!(format!("{base}{url}"));
                                }
                            }
                        }
                    }
                    let preview_files = data["preview_files"].take();
                    let html = if data["messages"].is_array() {
                        let mut history: History = serde_json::from_value(data.clone())?;
                        if !host.local {
                            history.origin = origin.clone();
                        }
                        Some(Arc::new(history.render()?))
                    } else {
                        None
                    };
                    let live = data["live"].as_str().unwrap_or("").to_owned();
                    let preview = if live.is_empty() {
                        String::new()
                    } else {
                        tokio::task::spawn_blocking(move || crate::streaming::render(&live, true))
                            .await?
                    };
                    tx.send_modify(|frame| {
                        if let Some(html) = html {
                            frame.html = html;
                            // Derive the origin from the subscribed peer, never the agent.
                            let request = &data["surface"];
                            frame.surface = Value::Null;
                            if let Some(session) = conversation.as_deref()
                                && request["session"] == session
                                && let Some(command) = request["id"].as_str()
                            {
                                let file = &request["file"];
                                let url = if let Some(path) = file["site"].as_str().filter(|p| p.starts_with("/site/")) {
                                    site_origin.as_ref().map(|base| format!("{base}{path}"))
                                } else {
                                    file["url"].as_str().filter(|p| p.starts_with("/files/")).map(|path| {
                                        if host.local { path.to_owned() } else { format!("{origin}{path}") }
                                    })
                                };
                                frame.surface = match (request["action"].as_str(), url) {
                                    (Some("show"), Some(url)) => json!({"session":session,"id":command,"url":url,"label":request["label"]}),
                                    (Some("hide"), None) => json!({"session":session,"id":command}),
                                    _ => Value::Null,
                                };
                            }
                            frame.busy = data["busy"].as_bool().unwrap_or(true);
                            frame.queue = data["queue"].take();
                        }
                        frame.preview = preview;
                        frame.preview_files = preview_files;
                        if !host.local {
                            frame.preview_origin.clone_from(&origin);
                        }
                        frame.revision = data["revision"].as_u64().unwrap_or_default();
                    });
                    match pipe.read().await {
                        Ok(next) => data = next,
                        Err(error) => return Err::<(), _>(error),
                    }
                }
            };
            let idle = async {
                loop {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    let mut chats = active.lock().unwrap();
                    if tx.receiver_count() == 1 {
                        chats.remove(&key);
                        return;
                    }
                }
            };
            tokio::select! {
                _=run => {active.lock().unwrap().remove(&key);}
                _=idle => {}
            }
        });
        Some(rx)
    }
}

#[derive(Clone)]
struct AppOrigins(String);

async fn index(State(web): State<Web>) -> Response {
    web.registry.touch();
    let frames = web.frames.clone();
    let apps = tokio::task::spawn_blocking(move || {
        std::env::home_dir()
            .map(|home| crate::workspace::services(&home, &frames))
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();
    let hosts = web.registry.hosts.borrow();
    let mut response = Html(
        Index {
            name: &hosts[0].name,
            sidebar: Sidebar { hosts: &hosts }.render().unwrap(),
            sites: web.frames.clone(),
            media: web.media.clone(),
            apps: json!(apps).to_string(),
        }
        .render()
        .unwrap(),
    )
    .into_response();
    response
        .extensions_mut()
        .insert(AppOrigins(apps.into_keys().collect::<Vec<_>>().join(" ")));
    response
}

async fn chat(State(web): State<Web>, Path(id): Path<String>) -> Result<Html<String>, StatusCode> {
    let host = web.locate(&id).ok_or(StatusCode::NOT_FOUND)?;
    let row = host
        .sessions
        .iter()
        .find(|s| s.chat.as_deref() == Some(&id))
        .unwrap();
    Ok(Html(
        Chat {
            id: &id,
            host: &host.name,
            title: &row.title,
        }
        .render()
        .unwrap(),
    ))
}

type CreateResult = Result<Json<Value>, (StatusCode, &'static str)>;
const UNCONFIRMED: (StatusCode, &str) = (
    StatusCode::BAD_GATEWAY,
    "Start unconfirmed. Check the host.",
);

fn creation_response(response: &Value) -> CreateResult {
    match response["error"].as_str() {
        Some("conflict") => Err((StatusCode::CONFLICT, "Session name taken or move pending.")),
        Some("invalid") => Err((
            StatusCode::BAD_REQUEST,
            "Use a shorter, printable session name.",
        )),
        None if response["id"].as_str().is_some_and(|id| !id.is_empty()) => {
            Ok(Json(json!({"id":response["id"]})))
        }
        _ => Err(UNCONFIRMED),
    }
}

async fn create(
    State(web): State<Web>,
    Path(target): Path<String>,
    body: Result<Json<daemon::Creation>, axum::extract::rejection::JsonRejection>,
) -> CreateResult {
    let Json(request) = body.map_err(|_| {
        (
            StatusCode::BAD_REQUEST,
            "Expected a creation key and session name.",
        )
    })?;
    let host = web
        .registry
        .hosts
        .borrow()
        .iter()
        .find(|h| h.name == target && matches!(h.state, HostState::Reachable))
        .cloned()
        .ok_or((StatusCode::NOT_FOUND, "Host unavailable."))?;
    request.plan(&host).map_err(|error| match error {
        CreationError::Invalid(reason) => (StatusCode::BAD_REQUEST, reason),
        CreationError::Conflict(reason) => (StatusCode::CONFLICT, reason),
    })?;
    let req = json!({"op":daemon::CREATE_NAMED, "host":target, "request":request});
    let (_, response) = daemon::open(&host, &req).await.map_err(|_| UNCONFIRMED)?;
    creation_response(&response)
}

async fn manifest(State(web): State<Web>) -> impl IntoResponse {
    let name = web.registry.hosts.borrow()[0].name.clone();
    let body = json!({
        "id":"/", "start_url":"/", "scope":"/", "name":name, "short_name":name,
        "lang":"en", "dir":"ltr", "display":"standalone", "orientation":"any",
        "theme_color":"#000000", "background_color":"#000000",
        "categories":["productivity","utilities","developer"],
        "description":format!("Private Pi sessions on {name} and your other hosts."),
        "icons":[
            {"src":"/icon-192.png","type":"image/png","sizes":"192x192","purpose":"any"},
            {"src":"/icon-512.png","type":"image/png","sizes":"512x512","purpose":"any maskable"}
        ],
        "prefer_related_applications":false
    });
    (
        [(header::CONTENT_TYPE, "application/manifest+json")],
        body.to_string(),
    )
}

#[derive(Deserialize)]
struct Message {
    mode: Option<String>,
    key: String,
    text: String,
}

async fn send(
    State(web): State<Web>,
    Path(id): Path<String>,
    Json(msg): Json<Message>,
) -> StatusCode {
    let Some(host) = web.locate(&id) else {
        return StatusCode::GONE;
    };
    if msg.text.trim().is_empty()
        || msg.text.encode_utf16().count() > 8000
        || msg.key.len() != 32
        || !msg.key.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return StatusCode::BAD_REQUEST;
    }
    let mode = msg.mode.as_deref().unwrap_or("steer");
    if !matches!(mode, "steer" | "followUp") {
        return StatusCode::BAD_REQUEST;
    }
    let req = json!({"op":"send","runtime":id,"text":msg.text,"key":msg.key,"mode":mode});
    match daemon::open(&host, &req).await {
        Ok((_, res)) if res["accepted"] == true => StatusCode::ACCEPTED,
        Ok(_) => StatusCode::CONFLICT,
        Err(_) => StatusCode::BAD_GATEWAY,
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Selection {
    id: String,
    count: u16,
}

pub fn settings_schema() -> Value {
    serde_json::from_str(include_str!("../settings.json")).expect("valid embedded Pi Web schema")
}

fn settings_response(web: &Web, mut snapshot: Value) -> Json<Value> {
    snapshot["host"] = json!(web.registry.hosts.borrow()[0].name);
    snapshot["schema"] = settings_schema();
    Json(snapshot)
}

async fn events(State(web): State<Web>, Query(sel): Query<Selection>) -> Response {
    let mut hosts = web.registry.hosts.clone();
    hosts.mark_changed();
    let mut settings = web.settings.subscribe();
    settings.mark_changed();
    let mut chat = if sel.id.is_empty() {
        None
    } else {
        web.subscribe(sel.id.clone(), sel.count.clamp(32, 256))
    };
    let (tx, rx) = tokio::sync::mpsc::channel(4);
    tokio::spawn(async move {
        let mut tick = interval(Duration::from_secs(3));
        let mut last = None;
        let mut heartbeat = interval(Duration::from_secs(12));
        let mut gone = !sel.id.is_empty() && chat.is_none();
        loop {
            let event = tokio::select! {
                _ = tx.closed() => break,
                // SSE comment keepalives are invisible to EventSource listeners.
                _ = heartbeat.tick() => Event::default().event("heartbeat").data("ok"),
                _ = tick.tick() => {
                    web.registry.touch();
                    continue;
                }
                result = settings.changed() => {
                    if result.is_err() { break; }
                    let current = settings.borrow_and_update();
                    Event::default().event("settings").data(current["revision"].to_string())
                }
                result = hosts.changed() => {
                    if result.is_err() { break; }
                    let hosts = hosts.borrow_and_update();
                    if chat.is_some() && !hosts.iter().any(|h| h.sessions.iter().any(|s| s.chat.as_ref() == Some(&sel.id))) {
                        chat = None;
                        gone = true;
                    }
                    Event::default().event("sidebar").data(Sidebar { hosts: &hosts }.render().unwrap())
                }
                _ = std::future::ready(()), if gone => {
                    gone = false;
                    Event::default().event("gone").data("offline")
                }
                result = async { chat.as_mut().unwrap().changed().await }, if chat.is_some() => {
                    if result.is_err() {
                        chat = None;
                        gone = true;
                        continue;
                    }
                    let frame = chat.as_mut().unwrap().borrow_and_update();
                    let mut data = serde_json::to_value(&*frame).unwrap();
                    // Each partial carries only the current turn. Coalescing cannot lose tokens.
                    if last.as_ref().is_none_or(|old| !Arc::ptr_eq(old, &frame.html)) {
                        data["html"] = Value::String((*frame.html).clone());
                        last = Some(frame.html.clone());
                    }
                    Event::default().event("turn").data(data.to_string())
                }
            };
            if !matches!(
                timeout(Duration::from_secs(10), tx.send(event)).await,
                Ok(Ok(()))
            ) {
                break;
            }
        }
    });
    Sse::new(stream::unfold(rx, |mut rx| async {
        rx.recv()
            .await
            .map(|event| (Ok::<_, Infallible>(event), rx))
    }))
    .keep_alive(KeepAlive::default())
    .into_response()
}

fn router(
    registry: Registry,
    settings: crate::settings::Store,
    authorities: Vec<String>,
    htmx: Vec<u8>,
    font: Vec<u8>,
    tls_domain: Option<String>,
) -> Router {
    let site_domain = tls_domain.clone().or_else(|| {
        authorities.iter().find_map(|host| {
            let suffix = host.strip_suffix(":8444")?.split_once('.')?.1;
            suffix.ends_with(".ts.net").then(|| suffix.to_owned())
        })
    });
    let scheme = if tls_domain.is_some() {
        "https"
    } else {
        "http"
    };
    let peers = registry
        .hosts
        .borrow()
        .iter()
        .map(|h| match &tls_domain {
            Some(domain) => format!("https://{}.{domain}:8445", h.name),
            None => format!("http://{}:8444", h.name),
        })
        .collect::<Vec<_>>()
        .join(" ");
    let media = authorities
        .iter()
        .map(|name| format!("{scheme}://{name}"))
        .chain(peers.split_whitespace().map(str::to_owned))
        .collect::<Vec<_>>()
        .join(" ");
    let frames = site_domain
        .as_deref()
        .map(|domain| {
            registry
                .hosts
                .borrow()
                .iter()
                .map(|host| format!("https://{}.{domain}:8446", host.name))
                .collect::<Vec<_>>()
                .join(" ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "'none'".to_owned());
    #[cfg(test)]
    let frames = if authorities == ["127.0.0.1:18448"] {
        "http://127.0.0.1:18449".to_owned()
    } else {
        frames
    };
    let mut app = Router::new()
        .route(
            "/files/{identity}/{signature}",
            get(
                |State(web): State<Web>,
                 Path((identity, signature)): Path<(String, String)>,
                 Query(query): Query<HashMap<String, String>>,
                 headers: axum::http::HeaderMap| async move {
                    let key = web.registry.signing_key.ok_or(StatusCode::NOT_FOUND)?;
                    crate::files::serve(
                        &key,
                        &identity,
                        &signature,
                        query.get("path").ok_or(StatusCode::NOT_FOUND)?,
                        &headers,
                        query.contains_key("download"),
                    )
                    .await
                },
            ),
        )
        .route("/", get(index))
        .route("/manifest.webmanifest", get(manifest))
        .route("/sessions/{host}", post(create))
        .route("/chat/{id}", get(chat))
        .route("/messages/{id}", post(send))
        .route("/events", get(events))
        .route("/workspace", post(|State(web): State<Web>, Json(request): Json<crate::workspace::Request>| async move {
            crate::workspace::handle(request, web.frames, web.media).await
        }))
        .route(
            "/settings",
            get(|State(web): State<Web>| async move {
                let mut rx = web.settings.subscribe();
                let ready = rx.wait_for(|value| value["revision"] != "");
                match timeout(Duration::from_secs(3), ready).await {
                    Ok(Ok(snapshot)) => settings_response(&web, snapshot.clone()).into_response(),
                    _ => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                }
            })
            .post(
                |State(web): State<Web>, Json(request): Json<Value>| async move {
                    web.settings
                        .save(request)
                        .await
                        .map(|snapshot| settings_response(&web, snapshot))
                },
            ),
        )
        .with_state(Web {
            settings,
            registry,
            tls_domain,
            site_domain,
            frames: frames.clone(),
            media,
            chats: Default::default(),
        });
    for (url, ty, body) in [
        (
            "/workspace.js",
            "text/javascript",
            include_bytes!("../assets/workspace.js").to_vec(),
        ),
        (
            "/workspace.css",
            "text/css",
            include_bytes!("../assets/workspace.css").to_vec(),
        ),
        (
            "/settings.js",
            "text/javascript",
            include_bytes!("../assets/settings.js").to_vec(),
        ),
        (
            "/settings.css",
            "text/css",
            include_bytes!("../assets/settings.css").to_vec(),
        ),
        (
            "/app.js",
            "text/javascript",
            include_bytes!("../assets/app.js").to_vec(),
        ),
        (
            "/style.css",
            "text/css",
            include_bytes!("../assets/style.css").to_vec(),
        ),
        ("/htmx.js", "text/javascript", htmx),
        (
            "/reader.js",
            "text/javascript",
            include_bytes!("../assets/reader.js").to_vec(),
        ),
        (
            "/transcript.js",
            "text/javascript",
            include_bytes!("../assets/transcript.js").to_vec(),
        ),
        (
            "/sw.js",
            "text/javascript",
            include_bytes!("../assets/sw.js").to_vec(),
        ),
        (
            "/icon-32.png",
            "image/png",
            include_bytes!("../assets/icon-32.png").to_vec(),
        ),
        (
            "/icon-180.png",
            "image/png",
            include_bytes!("../assets/icon-180.png").to_vec(),
        ),
        (
            "/icon-192.png",
            "image/png",
            include_bytes!("../assets/icon-192.png").to_vec(),
        ),
        (
            "/icon-512.png",
            "image/png",
            include_bytes!("../assets/icon-512.png").to_vec(),
        ),
        ("/font.ttf", "font/ttf", font),
    ] {
        let body = axum::body::Bytes::from(body);
        app = app.route(
            url,
            get(move || async move { ([(header::CONTENT_TYPE, ty)], body) }),
        );
    }
    app.layer(DefaultBodyLimit::max(65536))
        .layer(middleware::from_fn_with_state(
            (authorities, peers, frames, scheme),
            guard,
        ))
}

// Serve rewrites Host to localhost on Unix sockets and replaces the forwarded
// headers. Never trust these headers on the direct TCP listener.
fn serve_authority(headers: &axum::http::HeaderMap) -> Option<&str> {
    if headers.get(header::HOST)? != "localhost" || headers.get("x-forwarded-proto")? != "https" {
        return None;
    }
    headers.get("x-forwarded-host")?.to_str().ok()
}

async fn guard(
    State((authorities, peers, frames, scheme)): State<(Vec<String>, String, String, &'static str)>,
    req: Request,
    next: Next,
) -> Response {
    // Only the private Serve socket uses the HTTPS router. Never infer trust
    // from user-supplied X-Forwarded-* headers on the TCP listener.
    let allowed = match req.extensions().get::<ConnectInfo<SocketAddr>>() {
        Some(ConnectInfo(addr)) => {
            scheme == "http"
                && (matches!(addr.ip(), std::net::IpAddr::V4(ip) if tailnet(ip))
                    || (cfg!(test) && addr.ip().is_loopback()))
        }
        None => scheme == "https",
    };
    let h = req.headers();
    let host = if scheme == "https" {
        serve_authority(h)
    } else {
        h.get(header::HOST).and_then(|v| v.to_str().ok())
    }
    .unwrap_or("");
    // Reject cross-site forms and DNS rebinding even from a permitted tailnet device.
    let origin = format!("{scheme}://{host}");
    let file = req.uri().path().starts_with("/files/")
        && matches!(*req.method(), Method::GET | Method::HEAD);
    // A link from another site opens the app as a top-level document. Never
    // extend this exception to frames, fetches, event streams or commands.
    let navigation = req.method() == Method::GET
        && req.uri().path() == "/"
        && h.get("sec-fetch-mode").is_some_and(|v| v == "navigate")
        && h.get("sec-fetch-dest").is_some_and(|v| v == "document");
    if !allowed
        || !authorities.iter().any(|a| a == host)
        || (!file
            && !navigation
            && (!h
                .get(header::ORIGIN)
                .map_or(req.method() == Method::GET, |v| v == origin.as_str())
                || h.get("sec-fetch-site")
                    .is_some_and(|v| v != "same-origin" && v != "none")))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut res = next.run(req).await;
    // Use the same validated snapshot for the document and its CSP.
    let apps = res
        .extensions_mut()
        .remove::<AppOrigins>()
        .map(|a| a.0)
        .unwrap_or_default();
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    if !file {
        headers.insert(header::CONTENT_SECURITY_POLICY,format!("default-src 'none'; worker-src 'self'; manifest-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' https: {peers}; media-src 'self' {peers}; frame-src {frames} {apps}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'").parse().unwrap());
    }
    res
}

fn private_listener(name: &str) -> Result<tokio::net::UnixListener> {
    // The parent is owner-only; only the daemon holding picker-v1.sock gets here.
    let path = zmx_picker::directory().join(name);
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        ensure!(meta.file_type().is_socket(), "unexpected web socket path");
        std::fs::remove_file(&path)?;
    }
    Ok(tokio::net::UnixListener::bind(path)?)
}

pub async fn serve(registry: Registry, settings: crate::settings::Store) -> Result<()> {
    let output = timeout(
        Duration::from_secs(5),
        tokio::process::Command::new("tailscale")
            .args(["status", "--json"])
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    let net: Value = serde_json::from_slice(&output.stdout)?;
    ensure!(net["BackendState"] == "Running", "tailnet not running");
    let node = &net["Self"];
    let ip = node["TailscaleIPs"]
        .as_array()
        .context("addresses")?
        .iter()
        .filter_map(|v| v.as_str()?.parse::<Ipv4Addr>().ok())
        .find(|ip| tailnet(*ip))
        .context("no Tailscale IPv4 address")?;
    let dns = node["DNSName"]
        .as_str()
        .context("DNS name")?
        .trim_end_matches('.');
    let hosts = [
        ip.to_string(),
        dns.into(),
        dns.split('.').next().unwrap().into(),
        registry.hosts.borrow()[0].name.clone(),
    ];
    let htmx = std::fs::read(std::env::var("ZMX_HTMX")?)?;
    let font = std::fs::read(std::env::var("ZMX_FONT")?)?;
    let http = router(
        registry.clone(),
        settings.clone(),
        hosts.iter().map(|s| format!("{s}:8444")).collect(),
        htmx.clone(),
        font.clone(),
        None,
    );
    let listener = TcpListener::bind((ip, 8444)).await?;
    let direct = axum::serve(
        listener,
        http.into_make_service_with_connect_info::<SocketAddr>(),
    );
    if let Some((_, domain)) = dns.split_once('.') {
        let socket = private_listener("web-v2.sock")?;
        let pages = private_listener("sites-v2.sock")?;
        let authority = format!("{dns}:8446");
        let key = registry.signing_key;
        let ancestors = registry
            .hosts
            .borrow()
            .iter()
            .map(|h| {
                format!(
                    "https://{}.{domain}:8445 http://{}:8444 http://{}.{domain}:8444",
                    h.name, h.name, h.name
                )
            })
            .collect::<Vec<_>>()
            .join(" ");
        let sites = Router::new().route(
            "/site/{scope}/{sig}/{token}/{*path}",
            get(
                move |headers: axum::http::HeaderMap,
                      Query(query): Query<HashMap<String, String>>,
                      Path(params): Path<(String, String, String, String)>| async move {
                    if serve_authority(&headers) != Some(authority.as_str()) {
                        return Err(StatusCode::FORBIDDEN);
                    }
                    crate::files::site(
                        key.ok_or(StatusCode::NOT_FOUND)?,
                        params,
                        &ancestors,
                        query.contains_key("workspace"),
                    )
                    .await
                },
            ),
        );
        let secure = router(
            registry,
            settings,
            vec![format!("{dns}:8445")],
            htmx,
            font,
            Some(domain.to_owned()),
        );
        tokio::select! {
            result = direct.into_future() => result?,
            result = axum::serve(pages, sites.into_make_service()).into_future() => result?,
            result = axum::serve(socket, secure.into_make_service()).into_future() => result?,
        }
    } else {
        direct.await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_confirmed_named_starts_return_a_route() {
        for (reply, expected) in [
            (json!({"error":"conflict"}), StatusCode::CONFLICT),
            (json!({"error":"invalid"}), StatusCode::BAD_REQUEST),
            (json!({"error":"unknown"}), StatusCode::BAD_GATEWAY),
            (json!({}), StatusCode::BAD_GATEWAY),
            (json!({"id":""}), StatusCode::BAD_GATEWAY),
        ] {
            assert_eq!(creation_response(&reply).unwrap_err().0, expected);
        }
        assert_eq!(
            creation_response(&json!({"id":"route"})).unwrap().0,
            json!({"id":"route"})
        );
    }

    #[test]
    fn unix_serve_authority_requires_proxy_headers() {
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(header::HOST, "localhost".parse().unwrap());
        headers.insert("x-forwarded-host", "alpha.example:8445".parse().unwrap());
        assert_eq!(serve_authority(&headers), None);
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        assert_eq!(serve_authority(&headers), Some("alpha.example:8445"));
        headers.insert(header::HOST, "untrusted.example".parse().unwrap());
        assert_eq!(serve_authority(&headers), None);
    }

    #[test]
    fn tailnet_range() {
        for (ip, valid) in [
            ("100.63.255.255", false),
            ("100.64.0.0", true),
            ("100.127.255.255", true),
            ("100.128.0.0", false),
            ("127.0.0.1", false),
            ("192.168.1.1", false),
        ] {
            assert_eq!(tailnet(ip.parse().unwrap()), valid);
        }
    }

    #[test]
    fn sidebar_shows_every_host_but_only_chat_rows() {
        let host = |name: &str, state| HostSnapshot {
            name: name.into(),
            local: false,
            state,
            sessions: vec![],
        };
        let mut hosts = [
            host("starting", HostState::Connecting),
            host("failed", HostState::Unreachable("private failure".into())),
            host("empty", HostState::Reachable),
            host("shell", HostState::Reachable),
            host("live", HostState::Reachable),
        ];
        let mut row: zmx_picker::backend::Session = serde_json::from_value(json!({
            "key":{"host":"shell", "name":"private"}, "title":"private title", "clients":0,
            "state":"Idle", "active_jobs":0, "background":0, "subagents":0,
            "compacting":false, "move_token":""
        }))
        .unwrap();
        hosts[3].sessions.push(row.clone());
        hosts[4].sessions.push(row.clone());
        row.chat = Some("route".into());
        row.title = "Chat title".into();
        hosts[4].sessions.push(row);
        let html = Sidebar { hosts: &hosts }.render().unwrap();
        assert!(html.contains("starting <small data-discovery-incomplete>connecting</small>"));
        assert!(html.contains(
            "failed <small class=\"error\" data-discovery-incomplete>discovery unavailable</small>"
        ));
        assert_eq!(html.matches("data-discovery-incomplete").count(), 2);
        assert!(html.contains("empty <small>no chats</small>"));
        assert!(html.contains("shell <small>no chats</small>"));
        assert!(html.contains("<span>live</span>"));
        assert!(!html.contains("private"));
        // Only reachable hosts can start Pi, even when they have no chats yet.
        for name in ["empty", "shell", "live"] {
            assert!(html.contains(&format!("data-host=\"{name}\"")));
        }
        assert_eq!(html.matches("data-host=").count(), 3);
        assert_eq!(html.matches("data-id=").count(), 1);
        assert!(html.contains("/chat/route") && html.contains("Chat title"));
    }

    #[test]
    fn history_escapes_untrusted_content() {
        let messages = ["Pi", "You", "> extension"]
            .into_iter()
            .map(|label| Turn {
                label: label.into(),
                text: "<script>alert(1)</script> [click](javascript:alert(1))".into(),
                ..Default::default()
            })
            .collect();
        let html = History {
            files: Value::Null,
            origin: String::new(),
            messages,
            more: false,
        }
        .render()
        .unwrap();
        assert!(!html.contains("<script") && !html.contains("href=\"javascript:"));
    }

    #[test]
    fn renders_gfm_only_for_assistant_turns() {
        let text = "| A | B |\n|---|---|\n| 1 | 2 |\n\n- [x] ~~done~~";
        let history: History = serde_json::from_value(json!({"messages":[
            {"label":"Pi","text":text},{"label":"> read","text":text},
            {"label":"You","text":text}],"more":false}))
        .unwrap();
        let html = history.render().unwrap();
        assert_eq!(html.matches("<table>").count(), 1);
        assert!(html.contains("<del>done</del>") && html.contains("checkbox"));
    }

    // Browser acceptance fixture. Never point a loopback listener at the user's real home.
    #[tokio::test]
    #[ignore = "requires an isolated daemon, test HOME and browser"]
    async fn browser_fixture() -> Result<()> {
        let home = std::env::home_dir().unwrap();
        ensure!(
            home.join(".picker-test").is_file()
                && home
                    .canonicalize()?
                    .starts_with(std::env::temp_dir().canonicalize()?)
        );
        std::fs::create_dir_all(zmx_picker::directory())?;
        let mut registry = Registry::start(zmx_picker::backend::Backend::discover()?);
        let key = registry.signing_key.context("missing fixture key")?;
        // Exercise the real watch pipe with a synthetic assistant, never a user session.
        let session: zmx_picker::backend::Session = serde_json::from_value(json!({
            "key":{"host":"alpha","name":"demo"},"title":"Surface demo","clients":0,
            "state":"Idle","active_jobs":0,"background":0,"subagents":0,
            "compacting":false,"move_token":"","pi_pid":1,"chat":"demo","conversation":"fixture-session"
        }))?;
        let mut second = session.clone();
        second.title = "Second chat".into();
        second.chat = Some("other".into());
        second.conversation = Some("fixture-other".into());
        second.key.name = "other".into();
        let (_fleet, hosts) = watch::channel(vec![HostSnapshot {
            name: "alpha".into(),
            local: true,
            state: HostState::Reachable,
            sessions: vec![session, second],
        }]);
        registry.hosts = hosts;
        let picker = tokio::net::UnixListener::bind(zmx_picker::socket())?;
        let daemon = registry.clone();
        tokio::spawn(async move {
            while let Ok((client, _)) = picker.accept().await {
                tokio::spawn(daemon.clone().handle(client));
            }
        });
        let dir = home.join("Agents/artifacts/demo");
        std::fs::create_dir_all(&dir)?;
        let entry = dir.join("index.html");
        std::fs::write(
            &entry,
            r#"<!doctype html><link rel="stylesheet" href="demo.css"><button onclick="this.textContent++">0</button><script src="demo.js"></script>"#,
        )?;
        std::fs::write(dir.join("demo.css"), "body{background:#181818}")?;
        std::fs::write(dir.join("demo.js"), "document.title='demo'")?;
        let image = dir.join("example image.png");
        std::fs::write(&image, include_bytes!("../assets/icon-180.png"))?;
        let live = format!(
            "Here is the preview.\n\n![Example]({})\n\n[Open demo]({})\n\n![Audio]({})\n\n![Video]({})",
            image.display().to_string().replace(' ', "%20"),
            entry.display(),
            dir.join("tone.wav").display(),
            dir.join("movie.webm").display()
        );
        let chat = zmx_picker::directory().join("chat");
        std::fs::create_dir_all(&chat)?;
        let bridge = tokio::net::UnixListener::bind(chat.join("1.sock"))?;
        tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
            while let Ok((stream, _)) = bridge.accept().await {
                let live = live.clone();
                let entry = entry.clone();
                tokio::spawn(async move {
                    let mut stream = BufReader::new(stream);
                    let mut request = String::new();
                    stream.read_line(&mut request).await?;
                    if serde_json::from_str::<Value>(&request)?["op"] == "watch" {
                        for frame in [
                            json!({"messages":[],"more":false,"live":"","revision":1,"busy":true,"queue":[],
                                "surface":{"id":"first-show","session":"fixture-session","action":"show","path":entry,"label":"Demo"}}),
                            json!({"live":live,"revision":2}),
                        ] {
                            stream
                                .get_mut()
                                .write_all(format!("{frame}\n").as_bytes())
                                .await?;
                        }
                        stream.read_line(&mut request).await?;
                    }
                    Ok::<_, anyhow::Error>(())
                });
            }
        });
        let sites = Router::new().route(
            "/site/{scope}/{sig}/{token}/{*path}",
            get(
                move |Path(params), Query(q): Query<HashMap<String, String>>| async move {
                    crate::files::site(
                        key,
                        params,
                        "http://127.0.0.1:18448",
                        q.contains_key("workspace"),
                    )
                    .await
                },
            ),
        );
        let pages = TcpListener::bind("127.0.0.1:18449").await?;
        let service = TcpListener::bind("127.0.0.1:18450").await?;
        let counter = Router::new().route("/", get(|| async {
            Html(r#"<!doctype html><title>Counter</title><button onclick="this.textContent++">0</button>"#)
        }));
        let addr = "127.0.0.1:18448";
        let settings = crate::settings::Store::start(settings_schema());
        // Exercise Serve proxy semantics without a real tailnet or certificate.
        let proxy = router(
            registry.clone(),
            settings.clone(),
            vec!["fixture.test:8445".to_owned()],
            Vec::new(),
            Vec::new(),
            Some("test".to_owned()),
        );
        let listener = TcpListener::bind(addr).await?;
        let socket = tokio::net::UnixListener::bind(home.join("proxy.sock"))?;
        let app = router(
            registry,
            settings,
            vec![addr.into()],
            std::fs::read(std::env::var("ZMX_HTMX")?)?,
            std::fs::read(std::env::var("ZMX_FONT")?)?,
            None,
        );
        tokio::select! {
            result = axum::serve(pages, sites.into_make_service()).into_future() => result?,
            result = axum::serve(service, counter.into_make_service()).into_future() => result?,
            result = axum::serve(socket, proxy.into_make_service()).into_future() => result?,
            result = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            ).into_future() => result?,
        }
        Ok(())
    }
}

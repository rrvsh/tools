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
    backend::{HostSnapshot, HostState},
    tailnet,
};

#[derive(Template)]
#[template(path = "index.html")]
struct Index<'a> {
    name: &'a str,
    sidebar: String,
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
        markdown::to_html_with_options(&self.text, &markdown::Options::gfm()).unwrap_or_default()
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
    live: String,
    #[serde(skip)]
    html: Arc<String>,
}

type Subscriptions = Arc<Mutex<HashMap<(String, u16), watch::Receiver<Frame>>>>;
#[derive(Clone)]
struct Web {
    registry: Registry,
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
        tokio::spawn(async move {
            let run = async {
                let (mut pipe, mut data) =
                    daemon::open(&host, &json!({"op":"watch","runtime":id,"count":count})).await?;
                loop {
                    let html = if data["messages"].is_array() {
                        let mut history: History = serde_json::from_value(data.clone())?;
                        if !host.local {
                            history.origin = format!("http://{}:8444", host.name);
                        }
                        Some(Arc::new(history.render()?))
                    } else {
                        None
                    };
                    tx.send_modify(|frame| {
                        if let Some(html) = html {
                            frame.html = html;
                            frame.busy = data["busy"].as_bool().unwrap_or(true);
                            frame.queue = data["queue"].take();
                        }
                        frame.live = data["live"].as_str().unwrap_or("").to_owned();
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

async fn index(State(web): State<Web>) -> Html<String> {
    web.registry.touch();
    let hosts = web.registry.hosts.borrow();
    Html(
        Index {
            name: &hosts[0].name,
            sidebar: Sidebar { hosts: &hosts }.render().unwrap(),
        }
        .render()
        .unwrap(),
    )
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

async fn events(State(web): State<Web>, Query(sel): Query<Selection>) -> Response {
    let mut hosts = web.registry.hosts.clone();
    hosts.mark_changed();
    let mut chat = if sel.id.is_empty() {
        None
    } else {
        web.subscribe(sel.id.clone(), sel.count.clamp(32, 256))
    };
    let (tx, rx) = tokio::sync::mpsc::channel(4);
    tokio::spawn(async move {
        let mut tick = interval(Duration::from_secs(3));
        let mut last = None;
        let mut gone = !sel.id.is_empty() && chat.is_none();
        loop {
            let event = tokio::select! {
                _ = tx.closed() => break,
                _ = tick.tick() => {
                    web.registry.touch();
                    continue;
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

fn router(registry: Registry, authorities: Vec<String>, htmx: Vec<u8>, font: Vec<u8>) -> Router {
    let peers = registry
        .hosts
        .borrow()
        .iter()
        .map(|h| format!("http://{}:8444", h.name))
        .collect::<Vec<_>>()
        .join(" ");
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
        .route("/chat/{id}", get(chat))
        .route("/messages/{id}", post(send))
        .route("/events", get(events))
        .with_state(Web {
            registry,
            chats: Default::default(),
        });
    for (url, ty, body) in [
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
        ("/font.ttf", "font/ttf", font),
    ] {
        let body = axum::body::Bytes::from(body);
        app = app.route(
            url,
            get(move || async move { ([(header::CONTENT_TYPE, ty)], body) }),
        );
    }
    app.layer(DefaultBodyLimit::max(65536))
        .layer(middleware::from_fn_with_state((authorities, peers), guard))
}

async fn guard(
    State((authorities, peers)): State<(Vec<String>, String)>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    req: Request,
    next: Next,
) -> Response {
    let allowed = matches!(addr.ip(),std::net::IpAddr::V4(ip) if tailnet(ip))
        || (cfg!(test) && addr.ip().is_loopback());
    let h = req.headers();
    let host = h
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    // Reject cross-site forms and DNS rebinding even from a permitted tailnet device.
    let origin = format!("http://{host}");
    let file = req.uri().path().starts_with("/files/")
        && matches!(*req.method(), Method::GET | Method::HEAD);
    if !allowed
        || !authorities.iter().any(|a| a == host)
        || (!file
            && (!h
                .get(header::ORIGIN)
                .map_or(req.method() == Method::GET, |v| v == origin.as_str())
                || h.get("sec-fetch-site")
                    .is_some_and(|v| v != "same-origin" && v != "none")))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    if !file {
        headers.insert(header::CONTENT_SECURITY_POLICY,format!("default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' https: {peers}; media-src 'self' {peers}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'").parse().unwrap());
    }
    res
}

pub async fn serve(registry: Registry) -> Result<()> {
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
    let app = router(
        registry,
        hosts.iter().map(|s| format!("{s}:8444")).collect(),
        std::fs::read(std::env::var("ZMX_HTMX")?)?,
        std::fs::read(std::env::var("ZMX_FONT")?)?,
    );
    axum::serve(
        TcpListener::bind((ip, 8444)).await?,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
        assert!(html.contains("<h2>live</h2>"));
        assert!(!html.contains("private"));
        assert_eq!(html.matches("<button").count(), 1);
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
        ensure!(home.join(".picker-test").is_file() && home.starts_with(std::env::temp_dir()));
        let registry = Registry::start(zmx_picker::backend::Backend::discover()?);
        let addr = "127.0.0.1:18448";
        let app = router(
            registry,
            vec![addr.into()],
            std::fs::read(std::env::var("ZMX_HTMX")?)?,
            std::fs::read(std::env::var("ZMX_FONT")?)?,
        );
        axum::serve(
            TcpListener::bind(addr).await?,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await?;
        Ok(())
    }
}

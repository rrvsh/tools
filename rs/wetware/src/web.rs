use crate::{
    agent::{Agent, Message, Snapshot},
    peers::{self, Config},
};
use askama::Template;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Query, Request, State},
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response, Sse, sse::Event},
    routing::{get, post},
};
use futures_util::stream;
use std::{collections::BTreeMap, convert::Infallible, env, fs, sync::Arc, time::Duration};
use tokio::sync::watch;

struct Site {
    config: Config,
    agents: BTreeMap<String, Agent>,
    remote: BTreeMap<String, String>,
    readers: watch::Sender<()>,
    wake: BTreeMap<String, Arc<tokio::sync::Notify>>,
    views: BTreeMap<String, watch::Receiver<Snapshot>>,
}
type Web = Arc<Site>;
type Failure = StatusCode;

#[derive(Template)]
#[template(path = "index.html")]
struct Index<'a> {
    host: &'a str,
    peers: Vec<&'a str>,
    projects: Vec<&'a str>,
}

#[derive(serde::Deserialize)]
struct Artifact {
    path: String,
}

async fn local_file(
    State(web): State<Web>,
    Path(name): Path<String>,
    Query(q): Query<Artifact>,
) -> Result<Response, Failure> {
    let snapshot = web
        .agents
        .get(&name)
        .ok_or(StatusCode::NOT_FOUND)?
        .view
        .borrow()
        .clone();
    crate::artifact::local(q.path, snapshot)
        .await
        .map_err(|_| StatusCode::NOT_FOUND)
}

async fn index(State(web): State<Web>) -> Html<String> {
    Html(
        Index {
            host: &web.config.name,
            projects: web
                .views
                .keys()
                .filter_map(|key| key.strip_prefix("project:"))
                .collect(),
            peers: web.config.peers.keys().map(String::as_str).collect(),
        }
        .render()
        .unwrap(),
    )
}

async fn events(State(web): State<Web>, Path(name): Path<String>) -> Result<Response, Failure> {
    let mut selected = web.views.get(&name).ok_or(StatusCode::NOT_FOUND)?.clone();
    let readers = web.readers.subscribe();
    if let Some(wake) = web.wake.get(&name) {
        wake.notify_one();
    }
    selected.mark_changed();
    let feed = stream::unfold(
        (web, selected, String::new(), readers),
        |(web, mut view, last, readers)| async move {
            tokio::select! {
                result=view.changed()=>{result.ok()?;},
                _=tokio::time::sleep(Duration::from_secs(2))=>{}
            }
            let statuses: BTreeMap<_, _> = web
                .views
                .iter()
                .map(|(host, rx)| {
                    let v = rx.borrow();
                    (
                        host,
                        serde_json::json!({"state":v.status,"activity":v.activity}),
                    )
                })
                .collect();
            let data = serde_json::to_string(&(statuses, &*view.borrow_and_update())).ok()?;
            let event = if data == last {
                Event::default().comment("alive")
            } else {
                Event::default().data(&data)
            };
            Some((Ok::<_, Infallible>(event), (web, view, data, readers)))
        },
    );
    Ok(Sse::new(feed).into_response())
}

async fn send(agent: &Agent, msg: Message) -> Result<Json<Snapshot>, Failure> {
    match agent.send(msg).await {
        Ok(true) => Ok(Json(Snapshot::default())),
        Ok(false) => Err(StatusCode::CONFLICT),
        Err(_) => Err(StatusCode::BAD_GATEWAY),
    }
}

async fn submit(
    State(web): State<Web>,
    Path(host): Path<String>,
    Json(msg): Json<Message>,
) -> Result<StatusCode, Failure> {
    if let Some(agent) = web.agents.get(&host) {
        let _ = send(agent, msg).await?;
    } else {
        let (key, peer) = web
            .remote
            .get_key_value(&host)
            .ok_or(StatusCode::NOT_FOUND)?;
        peers::local(peer, key, Some(&msg), false)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
    }
    Ok(StatusCode::ACCEPTED)
}

fn authorized(config: &Config, h: &HeaderMap, write: bool, landing: bool) -> bool {
    let value = |name: &str| h.get(name).and_then(|s| s.to_str().ok());
    let authority = config.origin.split_once("://").unwrap().1;
    // Serve enforces tailnet access. Tagged devices have no user login.
    let destination = if config.origin.starts_with("https://") {
        value("host") == Some("localhost")
            && value("x-forwarded-host") == Some(authority)
            && value("x-forwarded-proto") == Some("https")
            && !h.contains_key("tailscale-funnel-request")
    } else {
        value("host") == Some(authority)
    };
    destination
        && (!write && !h.contains_key(header::ORIGIN)
            || value("origin") == Some(config.origin.as_str()))
        // Links from another port or site may open the page, never read the API.
        && (value("sec-fetch-site").is_none_or(|v| matches!(v, "same-origin" | "none"))
            || (landing && !write && value("sec-fetch-mode")==Some("navigate")
                && value("sec-fetch-dest")==Some("document")))
}

async fn guard(State(web): State<Web>, req: Request, next: Next) -> Response {
    let landing = req.method() == "GET" && req.uri().path() == "/";
    if !authorized(&web.config, req.headers(), req.method() == "POST", landing) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.entry(header::CONTENT_SECURITY_POLICY).or_insert("default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'".parse().unwrap());
    response
}

// Project ownership is fixed. Never resolve a browser-supplied agent as a host.
fn remote_agents(
    peers: &BTreeMap<String, String>,
    owner: &str,
    names: &std::collections::BTreeSet<String>,
) -> BTreeMap<String, String> {
    let mut remote = peers.clone();
    if let Some(origin) = peers.get(owner) {
        for project in names {
            remote.insert(format!("project:{project}"), origin.clone());
        }
    }
    remote
}

pub fn router(
    config: Config,
    agents: BTreeMap<String, Agent>,
    owner: &str,
    names: &std::collections::BTreeSet<String>,
) -> anyhow::Result<Router> {
    let font = fs::read(env::var("WETWARE_FONT")?)?;
    let js = std::path::PathBuf::from(env::var("WETWARE_JS")?);
    let markdown = fs::read(js.join("markdown.js"))?;
    let remend = fs::read(js.join("remend.js"))?;
    let (readers, _) = watch::channel(());
    let mut views: BTreeMap<_, _> = agents
        .iter()
        .map(|(key, agent)| (key.clone(), agent.view.clone()))
        .collect();
    let remote = remote_agents(&config.peers, owner, names);
    let mut wake = BTreeMap::new();
    for (name, origin) in &remote {
        let key = name.clone();
        let (tx, rx) = watch::channel(Snapshot::default());
        views.insert(name.clone(), rx);
        let origin = origin.clone();
        let demand = readers.clone();
        let signal = Arc::new(tokio::sync::Notify::new());
        wake.insert(name.clone(), signal.clone());
        tokio::spawn(async move {
            loop {
                // A selected agent uses push delivery. Fall back to polling old peers.
                if tx.receiver_count() > 1 && peers::follow(&origin, &key, &tx).await.is_ok() {
                    continue;
                }
                // Don't read a transcript merely to populate the directory.
                let next = if demand.receiver_count() == 0 {
                    Snapshot::default()
                } else {
                    peers::local(&origin, &key, None, tx.receiver_count() == 1)
                        .await
                        .unwrap_or_default()
                };
                tx.send_if_modified(|old| {
                    if *old != next {
                        *old = next;
                        true
                    } else {
                        false
                    }
                });
                tokio::select! {
                    _=signal.notified()=>{},
                    _=tokio::time::sleep(Duration::from_millis(if tx.receiver_count()>1 {500} else {2000}))=>{}
                }
            }
        });
    }
    let web = Arc::new(Site {
        config,
        agents,
        remote,
        views,
        readers,
        wake,
    });
    Ok(
        Router::new()
            .route("/", get(index))
            .route("/components",get(||async {
                ([("x-robots-tag","noindex, nofollow")],Html(include_str!("../templates/components.html")))
            }))
            .route("/components/report.html",get(||async {
                ([("content-security-policy","default-src 'none'; sandbox; frame-ancestors 'self'")],Html("<h1>build report</h1><p>48 passed</p>"))
            }))
            .route("/components/data.csv",get(||async {"host,jobs\nalpha,3\n"}))
            .route("/client.js",get(||async { ([(header::CONTENT_TYPE,"text/javascript")],include_str!("../assets/client.js")) }))
            .route("/components.js",get(||async { ([(header::CONTENT_TYPE,"text/javascript")],include_str!("../assets/components.js")) }))
            .route("/message.js",get(||async { ([(header::CONTENT_TYPE,"text/javascript")],include_str!("../assets/message.js")) }))
            .route(
                "/markdown.js",
                get(move || async move { ([(header::CONTENT_TYPE, "text/javascript")], markdown) }),
            )
            .route(
                "/remend.js",
                get(move || async move { ([(header::CONTENT_TYPE, "text/javascript")], remend) }),
            )
            .route(
                "/file/{host}",
                get(
                    |State(web): State<Web>,
                     Path(name): Path<String>,
                     Query(q): Query<Artifact>| async move {
                        if web.agents.contains_key(&name) {
                            return local_file(State(web),Path(name), Query(q)).await;
                        }
                        let (key,origin) = web.remote.get_key_value(&name).ok_or(StatusCode::NOT_FOUND)?;
                        crate::artifact::peer(origin,key, &q.path)
                            .await
                            .map_err(|_| StatusCode::NOT_FOUND)
                    },
                ),
            )
            .route("/file-local/{agent}", get(local_file))
            .route("/events/{host}", get(events))
            .route("/live/{agent}",get(|State(w):State<Web>,Path(key):Path<String>|async move{
                let mut rx=w.agents.get(&key).ok_or(StatusCode::NOT_FOUND)?.view.clone();
                rx.mark_changed();
                let feed=stream::unfold(rx,|mut rx|async move {
                    rx.changed().await.ok()?;
                    let event=Event::default().json_data(&*rx.borrow_and_update()).ok()?;
                    Some((Ok::<_,Infallible>(event),rx))
                });
                Ok::<_,Failure>(Sse::new(feed).keep_alive(Default::default()))
            }))
            .route("/messages/{host}", post(submit))
            .route("/status/{agent}",get(|State(w):State<Web>,Path(key):Path<String>|async move{
                w.agents.get(&key).map(|agent|Json(Snapshot{status:agent.view.borrow().status.clone(),activity:agent.view.borrow().activity.clone(),..Snapshot::default()})).ok_or(StatusCode::NOT_FOUND)
            }))
            .route("/local/{agent}",get(|State(w):State<Web>,Path(key):Path<String>|async move{
                w.agents.get(&key).map(|agent|Json(agent.view.borrow().clone())).ok_or(StatusCode::NOT_FOUND)
            }).post(|State(w):State<Web>,Path(key):Path<String>,Json(m):Json<Message>|async move{
                send(w.agents.get(&key).ok_or(StatusCode::NOT_FOUND)?,m).await
            }))
            .route(
                "/wetware.css",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/css")],
                        include_str!("../assets/wetware.css"),
                    )
                }),
            )
            .route(
                "/wetware.js",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "text/javascript")],
                        include_str!("../assets/wetware.js"),
                    )
                }),
            )
            .route(
                "/font.ttf",
                get(move || async move { ([(header::CONTENT_TYPE, "font/ttf")], font) }),
            )
            .layer(DefaultBodyLimit::max(65536))
            .layer(middleware::from_fn_with_state(web.clone(), guard))
            .with_state(web),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_requires_its_owner_and_cannot_shadow_a_host() {
        let mut peers = BTreeMap::from([("wetware".into(), "https://host".into())]);
        let names = ["tools".into(), "wetware".into()].into_iter().collect();
        assert_eq!(remote_agents(&peers, "alpha", &names), peers);
        peers.insert("alpha".into(), "https://owner".into());
        let routes = remote_agents(&peers, "alpha", &names);
        assert_eq!(routes["wetware"], "https://host");
        assert_eq!(routes["project:wetware"], "https://owner");
        assert_eq!(routes["project:tools"], "https://owner");
    }

    #[test]
    fn require_destination_and_same_origin_for_writes() {
        let mut config = Config {
            name: "a".into(),
            origin: "http://127.0.0.1:8454".into(),
            peers: BTreeMap::new(),
        };
        let mut headers = HeaderMap::new();
        headers.insert("host", "127.0.0.1:8454".parse().unwrap());
        assert!(authorized(&config, &headers, false, false));
        assert!(!authorized(&config, &headers, true, false));
        headers.insert("origin", config.origin.parse().unwrap());
        assert!(authorized(&config, &headers, true, false));
        headers.insert("host", "other.example".parse().unwrap());
        assert!(!authorized(&config, &headers, false, false));

        config.origin = "https://a.test.ts.net:8445".into();
        headers.insert("host", "localhost".parse().unwrap());
        headers.insert("x-forwarded-host", "a.test.ts.net:8445".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        headers.insert("origin", config.origin.parse().unwrap());
        assert!(authorized(&config, &headers, false, false));
        assert!(authorized(&config, &headers, true, false));
        headers.insert("tailscale-funnel-request", "true".parse().unwrap());
        assert!(!authorized(&config, &headers, false, false));
        headers.remove("tailscale-funnel-request");
        headers.insert("tailscale-user-login", "other".parse().unwrap());
        assert!(authorized(&config, &headers, true, false));
        headers.insert("sec-fetch-mode", "navigate".parse().unwrap());
        headers.insert("sec-fetch-dest", "document".parse().unwrap());
        headers.remove("origin");
        for site in ["same-site", "cross-site"] {
            headers.insert("sec-fetch-site", site.parse().unwrap());
            assert!(authorized(&config, &headers, false, true));
            assert!(!authorized(&config, &headers, false, false));
            assert!(!authorized(&config, &headers, true, true));
        }
        headers.insert("sec-fetch-dest", "iframe".parse().unwrap());
        assert!(!authorized(&config, &headers, false, true));
        headers.remove("sec-fetch-site");
        headers.insert("origin", "https://other.example".parse().unwrap());
        assert!(!authorized(&config, &headers, true, false));
    }
}

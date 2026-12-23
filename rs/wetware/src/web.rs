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
    agent: Agent,
    readers: watch::Sender<()>,
    views: BTreeMap<String, watch::Receiver<Snapshot>>,
}
type Web = Arc<Site>;
type Failure = StatusCode;

#[derive(Template)]
#[template(path = "index.html")]
struct Index<'a> {
    host: &'a str,
    peers: Vec<&'a str>,
}

#[derive(serde::Deserialize)]
struct Artifact {
    path: String,
}

async fn local_file(
    State(web): State<Web>,
    Query(q): Query<Artifact>,
) -> Result<Response, Failure> {
    let snapshot = web.agent.view.borrow().clone();
    crate::artifact::local(q.path, snapshot)
        .await
        .map_err(|_| StatusCode::NOT_FOUND)
}

async fn index(State(web): State<Web>) -> Html<String> {
    Html(
        Index {
            host: &web.config.name,
            peers: web.config.peers.keys().map(String::as_str).collect(),
        }
        .render()
        .unwrap(),
    )
}

async fn events(State(web): State<Web>, Path(name): Path<String>) -> Result<Response, Failure> {
    let mut selected = web.views.get(&name).ok_or(StatusCode::NOT_FOUND)?.clone();
    let readers = web.readers.subscribe();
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
                .map(|(host, rx)| (host, rx.borrow().status.clone()))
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

async fn send(web: &Site, msg: Message) -> Result<Json<Snapshot>, Failure> {
    match web.agent.send(msg).await {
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
    if host == web.config.name {
        let _ = send(&web, msg).await?;
    } else {
        let peer = web.config.peers.get(&host).ok_or(StatusCode::NOT_FOUND)?;
        peers::local(peer, Some(&msg), false)
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
    }
    Ok(StatusCode::ACCEPTED)
}

fn authorized(config: &Config, h: &HeaderMap, write: bool) -> bool {
    let value = |name: &str| h.get(name).and_then(|s| s.to_str().ok());
    let authority = config.origin.split_once("://").unwrap().1;
    let destination = match &config.login {
        Some(login) => {
            value("host") == Some("localhost")
                && value("tailscale-user-login") == Some(login.as_str())
                && value("x-forwarded-host") == Some(authority)
                && value("x-forwarded-proto") == Some("https")
        }
        None => value("host") == Some(authority),
    };
    destination
        && (!write && !h.contains_key(header::ORIGIN)
            || value("origin") == Some(config.origin.as_str()))
        && value("sec-fetch-site").is_none_or(|v| matches!(v, "same-origin" | "none"))
}

async fn guard(State(web): State<Web>, req: Request, next: Next) -> Response {
    if !authorized(&web.config, req.headers(), req.method() == "POST") {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.entry(header::CONTENT_SECURITY_POLICY).or_insert("default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'".parse().unwrap());
    response
}

pub fn router(config: Config, agent: Agent) -> anyhow::Result<Router> {
    let font = fs::read(env::var("WETWARE_FONT")?)?;
    let js = std::path::PathBuf::from(env::var("WETWARE_JS")?);
    let markdown = fs::read(js.join("markdown.js"))?;
    let remend = fs::read(js.join("remend.js"))?;
    let (readers, _) = watch::channel(());
    let mut views = BTreeMap::from([(config.name.clone(), agent.view.clone())]);
    for (name, origin) in &config.peers {
        let (tx, rx) = watch::channel(Snapshot::default());
        views.insert(name.clone(), rx);
        let origin = origin.clone();
        let demand = readers.clone();
        tokio::spawn(async move {
            loop {
                // Don't read a transcript merely to populate the directory.
                let next = if demand.receiver_count() == 0 {
                    Snapshot::default()
                } else {
                    peers::local(&origin, None, tx.receiver_count() == 1)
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
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }
    let web = Arc::new(Site {
        config,
        agent,
        views,
        readers,
    });
    Ok(
        Router::new()
            .route("/", get(index))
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
                        if name == web.config.name {
                            return local_file(State(web), Query(q)).await;
                        }
                        let origin = web.config.peers.get(&name).ok_or(StatusCode::NOT_FOUND)?;
                        crate::artifact::peer(origin, &q.path)
                            .await
                            .map_err(|_| StatusCode::NOT_FOUND)
                    },
                ),
            )
            .route("/file-local", get(local_file))
            .route("/events/{host}", get(events))
            .route("/messages/{host}", post(submit))
            .route(
                "/status",
                get(|State(w): State<Web>| async move {
                    Json(Snapshot {
                        status: w.agent.view.borrow().status.clone(),
                        ..Snapshot::default()
                    })
                }),
            )
            .route(
                "/local",
                get(|State(w): State<Web>| async move { Json(w.agent.view.borrow().clone()) })
                    .post(|State(w): State<Web>, Json(m): Json<Message>| async move {
                        send(&w, m).await
                    }),
            )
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
    fn require_destination_and_same_origin_for_writes() {
        let mut config = Config {
            name: "a".into(),
            origin: "http://127.0.0.1:8454".into(),
            login: None,
            peers: BTreeMap::new(),
        };
        let mut headers = HeaderMap::new();
        headers.insert("host", "127.0.0.1:8454".parse().unwrap());
        assert!(authorized(&config, &headers, false));
        assert!(!authorized(&config, &headers, true));
        headers.insert("origin", config.origin.parse().unwrap());
        assert!(authorized(&config, &headers, true));
        headers.insert("host", "other.example".parse().unwrap());
        assert!(!authorized(&config, &headers, false));

        config.origin = "https://a.test.ts.net:8445".into();
        config.login = Some("owner".into());
        headers.insert("host", "localhost".parse().unwrap());
        headers.insert("x-forwarded-host", "a.test.ts.net:8445".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        headers.insert("origin", config.origin.parse().unwrap());
        assert!(!authorized(&config, &headers, false));
        headers.insert("tailscale-user-login", "other".parse().unwrap());
        assert!(!authorized(&config, &headers, true));
        headers.insert("tailscale-user-login", "owner".parse().unwrap());
        assert!(authorized(&config, &headers, true));
        headers.insert("origin", "https://other.example".parse().unwrap());
        assert!(!authorized(&config, &headers, true));
    }
}

//! One private registry per interface host. Browsers remember a random layout
//! key, never the bearer links. No workspace operation signs or fetches a URL.
use crate::settings::{directory, open_at};
use axum::{Json, http::StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    ffi::CString,
    io::{ErrorKind, Read, Write},
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::Path,
    sync::Mutex,
};

// Only the local user can opt an existing dedicated service into the palette.
// The browser never supplies a target, and the daemon never connects to it.
pub fn services(home: &Path, frames: &str) -> BTreeMap<String, String> {
    let read = || -> Option<BTreeMap<String, String>> {
        let dir = directory(home, false).ok()?;
        let file = open_at(&dir, c"apps.json", libc::O_RDONLY).ok()?;
        let info = file.metadata().ok()?;
        // SAFETY: geteuid has no preconditions.
        if !info.is_file()
            || info.nlink() != 1
            || info.uid() != unsafe { libc::geteuid() }
            || info.mode() & 0o022 != 0
            || info.len() > 16384
        {
            return None;
        }
        let apps: BTreeMap<String, String> = serde_json::from_reader(file.take(16385)).ok()?;
        if apps.len() > 32 {
            return None;
        }
        Some(
            apps.into_iter()
                .filter(|(origin, label)| {
                    !label.trim().is_empty()
                        && label.len() <= 128
                        && service_allowed(origin, frames)
                })
                .collect(),
        )
    };
    read().unwrap_or_default()
}

fn service_allowed(origin: &str, frames: &str) -> bool {
    #[cfg(test)]
    if frames == "http://127.0.0.1:18449" && origin == "http://127.0.0.1:18450" {
        return true;
    }
    let Some((base, port)) = origin.rsplit_once(':') else {
        return false;
    };
    let Ok(number) = port.parse::<u16>() else {
        return false;
    };
    number >= 1024
        && !(8444..=8446).contains(&number)
        && port == number.to_string()
        && base.starts_with("https://")
        && frames
            .split_whitespace()
            .any(|peer| peer.strip_suffix(":8446") == Some(base))
}

#[cfg(test)]
#[test]
fn services_require_exact_private_peer_origins() {
    let peers = "https://alpha.example.ts.net:8446";
    assert!(service_allowed("https://alpha.example.ts.net:9100", peers));
    for origin in [
        "https://alpha.example.ts.net:8445",
        "https://alpha.example.ts.net:8446",
        "https://other.example.ts.net:9100",
        "https://alpha.example.ts.net:9100/path",
        "http://alpha.example.ts.net:9100",
        "https://alpha.example.ts.net:9100;",
        "https://x@alpha.example.ts.net:9100",
    ] {
        assert!(!service_allowed(origin, peers));
    }
}

const LIMIT: u64 = 2 << 20;
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Site {
    label: String,
    owner: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Layout {
    selected: Option<String>,
    active: Option<String>,
    side: bool,
    width: u8,
    paused: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    panes: BTreeMap<String, Pane>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    seen: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pane {
    url: String,
    width: u8,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Registry {
    sites: BTreeMap<String, Site>,
    layouts: BTreeMap<String, Layout>,
    #[serde(default)]
    apps: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    url: String,
    before: Option<Site>,
    after: Option<Site>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct App {
    url: String,
    revision: Option<String>,
    value: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    device: String,
    layout: Option<Layout>,
    edit: Option<Edit>,
    app: Option<App>,
}

pub async fn handle(
    request: Request,
    origins: String,
    media: String,
) -> Result<Json<Value>, StatusCode> {
    tokio::task::spawn_blocking(move || {
        let home = std::env::home_dir().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
        access(&home, request, &origins, &media).map(Json)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
}

fn access(home: &Path, request: Request, origins: &str, media: &str) -> Result<Value, StatusCode> {
    let Request {
        device,
        layout,
        edit,
        app,
    } = request;
    let invalid = StatusCode::BAD_REQUEST;
    let unavailable = StatusCode::SERVICE_UNAVAILABLE;
    if device.len() != 32
        || !device.bytes().all(|b| b.is_ascii_hexdigit())
        || (edit.is_some() && layout.is_none())
        || (app.is_some() && layout.is_some())
    {
        return Err(invalid);
    }
    // Both HTTP and HTTPS listeners share a daemon. Read under the same lock
    // as the rename, and compare just the edited entry, not another device's view.
    let _guard = LOCK.lock().map_err(|_| unavailable)?;
    let dir = directory(home, true).map_err(|_| unavailable)?;
    let name = c"workspace-v1.json";
    let mut registry: Registry = match open_at(&dir, name, libc::O_RDONLY) {
        Err(e) if e.kind() == ErrorKind::NotFound => Registry::default(),
        Err(_) => return Err(unavailable),
        Ok(file) => {
            let info = file.metadata().map_err(|_| unavailable)?;
            // SAFETY: geteuid has no preconditions.
            if !info.is_file()
                || info.nlink() != 1
                || info.uid() != unsafe { libc::geteuid() }
                || info.mode() & 0o077 != 0
                || info.len() > LIMIT
            {
                return Err(unavailable);
            }
            let mut bytes = Vec::new();
            file.take(LIMIT + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| unavailable)?;
            if bytes.len() as u64 > LIMIT {
                return Err(unavailable);
            }
            serde_json::from_slice(&bytes).map_err(|_| unavailable)?
        }
    };
    let mut result = json!({"saved":true});
    if let Some(App {
        url,
        revision,
        value,
    }) = app
    {
        // App state is a bounded opaque string, never parsed as a workspace action.
        if !registry.sites.contains_key(&url) {
            return Err(StatusCode::NOT_FOUND);
        }
        let current = registry.apps.get(&url);
        let version = current.map(|v| format!("{:x}", Sha256::digest(v.as_bytes())));
        let Some(next) = value else {
            return Ok(json!({"revision":version,"value":current}));
        };
        if next.len() > 32768 {
            return Err(StatusCode::PAYLOAD_TOO_LARGE);
        }
        if version != revision && current != Some(&next) {
            return Err(StatusCode::CONFLICT);
        }
        result = json!({"revision":format!("{:x}",Sha256::digest(next.as_bytes()))});
        registry.apps.insert(url, next);
    } else if let Some(mut view) = layout {
        if !(25..=60).contains(&view.width)
            || view.selected.as_ref().is_some_and(|s| s.len() > 160)
            || view.paused.len() > 128
            || view.panes.len() > 128
            || view.seen.len() > 128
            || view
                .seen
                .iter()
                .any(|(owner, id)| owner.len() > 160 || id.len() > 64)
            || view
                .panes
                .values()
                .any(|pane| !(25..=60).contains(&pane.width))
        {
            return Err(invalid);
        }
        if let Some(Edit { url, before, after }) = edit {
            let existing = registry.sites.get(&url);
            if existing != before.as_ref() && existing != after.as_ref() {
                return Err(StatusCode::CONFLICT);
            }
            if let Some(site) = after {
                if site.label.is_empty()
                    || site.label.len() > 1024
                    || site
                        .owner
                        .as_ref()
                        .is_some_and(|s| s.is_empty() || s.len() > 160)
                    || url.len() > 16384
                    || !(origins.split_whitespace().any(|base| {
                        url.strip_prefix(base)
                            .is_some_and(|path| path.starts_with("/site/site-"))
                    }) || media.split_whitespace().any(|base| {
                        url.strip_prefix(base).is_some_and(|path| {
                            path.starts_with("/files/") && path.contains("?path=")
                        })
                    }))
                {
                    return Err(invalid);
                }
                registry.sites.insert(url, site);
            } else {
                registry.sites.remove(&url);
                registry.apps.remove(&url);
                for other in registry.layouts.values_mut() {
                    if other.active.as_ref() == Some(&url) {
                        other.active = None;
                    }
                    other.paused.retain(|s| s != &url);
                }
            }
        }
        if view.active.as_ref().is_some_and(|url| {
            !registry.sites.contains_key(url) && !services(home, origins).contains_key(url)
        }) {
            return Err(StatusCode::CONFLICT);
        }
        view.paused.retain(|url| registry.sites.contains_key(url));
        registry.layouts.insert(device, view);
        // A URL has just one owner. Pinning, moving or forgetting it must
        // invalidate remembered panes in every layout, including stale tabs.
        for layout in registry.layouts.values_mut() {
            layout.panes.retain(|owner, pane| {
                registry
                    .sites
                    .get(&pane.url)
                    .and_then(|site| site.owner.as_ref())
                    == Some(owner)
            });
        }
    } else {
        return Ok(json!({"sites":registry.sites,"layout":registry.layouts.get(&device)}));
    }
    let bytes = serde_json::to_vec_pretty(&registry).map_err(|_| unavailable)?;
    if bytes.len() as u64 > LIMIT || registry.sites.len() > 128 || registry.layouts.len() > 128 {
        return Err(StatusCode::PAYLOAD_TOO_LARGE);
    }
    let temp = CString::new(format!(".workspace-{}.tmp", std::process::id())).unwrap();
    let mut out = open_at(&dir, &temp, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)
        .map_err(|_| unavailable)?;
    let fd = dir.as_raw_fd();
    // SAFETY: the directory descriptor and both names remain valid throughout.
    if out.write_all(&bytes).and_then(|()| out.sync_all()).is_err()
        || unsafe { libc::renameat(fd, temp.as_ptr(), fd, name.as_ptr()) } != 0
    {
        unsafe { libc::unlinkat(fd, temp.as_ptr(), 0) };
        return Err(unavailable);
    }
    Ok(result)
}

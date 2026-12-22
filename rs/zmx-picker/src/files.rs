use anyhow::{Result, ensure};
use axum::{
    body::Body,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::{StreamExt, stream};
use hmac::{Hmac, Mac};
use markdown::mdast::Node;
use percent_encoding::{NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use serde_json::{Value, json};
use sha2::Sha256;
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

type Signer = Hmac<Sha256>;

pub fn load_key() -> Result<[u8; 32]> {
    let path = zmx_picker::directory().join("files.key");
    let mut key = [0; 32];
    if !path.try_exists()? {
        File::open("/dev/urandom")?.read_exact(&mut key)?;
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)?
            .write_all(&key)?;
    } else {
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let info = file.metadata()?;
        ensure!(
            info.is_file() && info.len() == 32 && info.mode() & 0o077 == 0 && info.nlink() == 1,
            "unsafe file signing key"
        );
        file.read_exact(&mut key)?;
    }
    Ok(key)
}

// A Markdown example or a model quoting a prompt must not expose arbitrary user secrets.
fn allowed(home: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(home) else {
        return false;
    };
    ["Agents/artifacts","Downloads","Music","Pictures","Videos"].iter().any(|root|relative.starts_with(root))
        && relative.components().all(|c|matches!(c,std::path::Component::Normal(s) if !s.as_encoded_bytes().starts_with(b".")))
}

fn kind(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "flac" => "audio/flac",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        _ => "application/octet-stream",
    }
}

fn signer(key: &[u8; 32], identity: &str, path: &str) -> Signer {
    let mut mac = Signer::new_from_slice(key).unwrap();
    mac.update(identity.as_bytes());
    mac.update(&[0]);
    mac.update(path.as_bytes());
    mac
}

fn site_directory(home: &Path, root: &Path) -> bool {
    root.strip_prefix(home.join("Agents/artifacts"))
        .is_ok_and(|path| !path.as_os_str().is_empty())
}

fn describe(home: &Path, key: &[u8; 32], path: &str) -> Option<Value> {
    if !allowed(home, Path::new(path)) {
        return None;
    }
    describe_path(home, key, path, false)
}

// Only the local CLI can grant a site outside the automatic Markdown roots.
// Sign the directory identity separately: replacing the HTML is allowed, moving
// a different directory into place is not.
fn describe_path(home: &Path, key: &[u8; 32], path: &str, explicit: bool) -> Option<Value> {
    let p = Path::new(path);
    if p.canonicalize().ok()? != p || path.len() > 4096 {
        return None;
    }
    let info = p.symlink_metadata().ok()?;
    if !info.is_file() || info.nlink() != 1 {
        return None;
    }
    // Pin the file identity so a replacement at the same path cannot inherit a link.
    let identity = format!("{}-{}", info.dev(), info.ino());
    let mac = signer(key, &identity, path).finalize().into_bytes();
    let encoded = utf8_percent_encode(path, NON_ALPHANUMERIC);
    let mut result = json!({"url":format!("/files/{identity}/{mac:x}?path={encoded}"),"name":p.file_name()?.to_str()?,"type":kind(p),"size":info.len()});
    if matches!(
        p.extension()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "html" | "htm"
    ) {
        // Separate capability: an existing download URL must not grant directory access.
        let scope = if explicit {
            let dir = p.parent()?;
            if dir == home
                || !dir.starts_with(home)
                || p.strip_prefix(home)
                    .ok()?
                    .iter()
                    .any(|c| c.as_encoded_bytes().starts_with(b"."))
            {
                return None;
            }
            let parent = dir.metadata().ok()?;
            format!("site-local-{}-{}", parent.dev(), parent.ino())
        } else if site_directory(home, p.parent()?) {
            let parent = p.parent()?.metadata().ok()?;
            format!("site-{}-{}", parent.dev(), parent.ino())
        } else {
            format!("site-file-{identity}")
        };
        let signature = signer(key, &scope, path).finalize().into_bytes();
        let token = path
            .as_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let name = utf8_percent_encode(p.file_name()?.to_str()?, NON_ALPHANUMERIC);
        result["site"] = json!(format!("/site/{scope}/{signature:x}/{token}/{name}"));
    }
    Some(result)
}

pub fn local_link(path: &Path, site: bool) -> Result<String> {
    let home = std::env::home_dir().ok_or_else(|| anyhow::anyhow!("no home directory"))?;
    let entry = if site && path.is_dir() {
        path.join("index.html")
    } else {
        path.to_owned()
    };
    let path = std::path::absolute(entry)?;
    ensure!(
        path.starts_with(&home)
            && path.canonicalize()? == path
            && !path
                .strip_prefix(&home)?
                .iter()
                .any(|part| part.as_encoded_bytes().starts_with(b".")),
        "use a real path under your home directory"
    );
    let file = describe_path(&home, &load_key()?, path.to_str().unwrap_or_default(), site)
        .ok_or_else(|| {
            anyhow::anyhow!("not a shareable regular file or dedicated site directory")
        })?;
    let part = file[if site { "site" } else { "url" }]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("site requires an HTML entry"))?;
    let output = std::process::Command::new("tailscale")
        .args(["status", "--json"])
        .output()?;
    let status: Value = serde_json::from_slice(&output.stdout)?;
    let dns = status["Self"]["DNSName"]
        .as_str()
        .unwrap_or_default()
        .trim_end_matches('.');
    ensure!(
        output.status.success() && !dns.is_empty(),
        "missing Tailscale hostname"
    );
    Ok(format!(
        "https://{dns}:{}{part}",
        if site { 8446 } else { 8445 }
    ))
}

// Run on the session host, before the watch stream crosses SSH. No browser-supplied path is signed.
pub fn annotate(frame: &mut Value, home: &Path, key: &[u8; 32], previous: &Value) {
    if let Some(messages) = frame["messages"].as_array() {
        let replies = messages
            .iter()
            .filter(|m| m["label"] == "Pi")
            .filter_map(|m| m["text"].as_str());
        frame["files"] = references(replies, home, key, &Value::Null);
        // Never forward an unsigned path as a browser command. A missing or
        // unsupported artifact is not an instruction to hide an existing pane.
        if let Some(request) = frame.get_mut("surface")
            && let Some(path) = request.get_mut("path").map(Value::take)
        {
            let file = path
                .as_str()
                .filter(|p| {
                    Path::new(p)
                        .parent()
                        .is_some_and(|dir| site_directory(home, dir))
                })
                .and_then(|p| describe(home, key, p));
            if let Some(file) = file {
                request["file"] = file;
            } else {
                *request = Value::Null;
            }
        }
    }
    // The Pi bridge supplies only assistant text in live. Never look up a URL
    // supplied by the browser or reuse the completed history as preview grants.
    if let Some(live) = frame["live"].as_str().filter(|s| !s.is_empty()) {
        frame["preview_files"] = references([live], home, key, previous);
    }
}

fn references<'a>(
    texts: impl IntoIterator<Item = &'a str>,
    home: &Path,
    key: &[u8; 32],
    previous: &Value,
) -> Value {
    let mut files = serde_json::Map::new();
    for text in texts {
        if !text.contains("](") && !text.contains("]:") {
            continue;
        };
        let Ok(root) = markdown::to_mdast(text, &markdown::ParseOptions::gfm()) else {
            continue;
        };
        // Resolve only referenced definitions, in document order (first definition wins).
        let mut definitions = std::collections::HashMap::new();
        let mut pending = vec![&root];
        while let Some(node) = pending.pop() {
            if let Node::Definition(def) = node {
                definitions.entry(&def.identifier).or_insert(&def.url);
            }
            if let Some(children) = node.children() {
                pending.extend(children.iter().rev());
            }
        }
        let mut nodes = vec![&root];
        while let Some(node) = nodes.pop() {
            if let Some(children) = node.children() {
                nodes.extend(children);
            }
            let Some(url) = (match node {
                Node::Link(l) => Some(&l.url),
                Node::Image(i) => Some(&i.url),
                Node::LinkReference(l) => definitions.get(&l.identifier).copied(),
                Node::ImageReference(i) => definitions.get(&i.identifier).copied(),
                _ => None,
            }) else {
                continue;
            };
            if !url.starts_with('/')
                || url.starts_with("//")
                || url.len() > 4096
                || files.len() >= 128
            {
                continue;
            }
            let Ok(path) = percent_decode_str(url).decode_utf8() else {
                continue;
            };
            if !files.contains_key(path.as_ref())
                && let Some(file) = previous
                    .get(path.as_ref())
                    .cloned()
                    .or_else(|| describe(home, key, &path))
            {
                files.insert(path.into_owned(), file);
            }
        }
    }
    Value::Object(files)
}

// Each site is rooted at the linked HTML file's directory. Open components
// relative to pinned directory descriptors so a symlink swap cannot escape it.
fn open_site(
    home: &Path,
    key: &[u8; 32],
    scope: &str,
    signature: &str,
    token: &str,
    relative: &str,
) -> Option<(File, &'static str)> {
    use std::os::fd::{AsRawFd, FromRawFd};
    let decode = |hex: &str| {
        if !hex.is_ascii() || !hex.len().is_multiple_of(2) {
            return None;
        }
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
            .collect::<Option<Vec<_>>>()
    };
    if token.len() > 8192
        || signature.len() != 64
        || relative.len() > 4096
        || !scope.starts_with("site-")
    {
        return None;
    }
    let path = String::from_utf8(decode(token)?).ok()?;
    signer(key, scope, &path)
        .verify_slice(&decode(signature)?)
        .ok()?;
    let entry = Path::new(&path);
    let explicit = scope.starts_with("site-local-");
    if !explicit && !allowed(home, entry) {
        return None;
    }
    let root = entry.parent()?;
    let mut file = File::open(home).ok()?;
    let open = |dir: &File, part: &str, flags| {
        if part.is_empty() || part.starts_with('.') || part.contains(['/', '\\']) {
            return None;
        }
        let name = std::ffi::CString::new(part).ok()?;
        // SAFETY: the descriptor is borrowed for openat; a successful result
        // is a fresh descriptor transferred exactly once to File.
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK | flags,
            )
        };
        if fd < 0 {
            return None;
        }
        Some(unsafe { File::from_raw_fd(fd) })
    };
    for part in root.strip_prefix(home).ok()?.iter() {
        file = open(&file, part.to_str()?, libc::O_DIRECTORY)?;
    }
    let entry_name = entry.file_name()?.to_str()?;
    let entry_file = open(&file, entry_name, 0)?;
    let meta = entry_file.metadata().ok()?;
    if !meta.is_file() || meta.nlink() != 1 {
        return None;
    }
    // Only dedicated site directories allow replacing the entry or reading siblings.
    if explicit {
        let info = file.metadata().ok()?;
        if root == home || scope != format!("site-local-{}-{}", info.dev(), info.ino()) {
            return None;
        }
    } else if site_directory(home, root) {
        let info = file.metadata().ok()?;
        if scope != format!("site-{}-{}", info.dev(), info.ino()) {
            return None;
        }
    } else if relative != entry_name || scope != format!("site-file-{}-{}", meta.dev(), meta.ino())
    {
        return None;
    }
    if relative == entry_name {
        return Some((entry_file, "text/html; charset=utf-8"));
    }
    let resource = Path::new(relative);
    let mime = match resource
        .extension()?
        .to_str()?
        .to_ascii_lowercase()
        .as_str()
    {
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "svg" => "image/svg+xml",
        "wasm" => "application/wasm",
        "json" => "application/json",
        "html" | "htm" => "text/html; charset=utf-8",
        _ => kind(resource),
    };
    if mime == "application/octet-stream" {
        return None;
    }
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        file = open(
            &file,
            part,
            if parts.peek().is_some() {
                libc::O_DIRECTORY
            } else {
                0
            },
        )?;
    }
    let meta = file.metadata().ok()?;
    (meta.is_file() && meta.nlink() == 1).then_some((file, mime))
}

pub async fn site(
    key: [u8; 32],
    (scope, sig, token, path): (String, String, String, String),
    ancestors: &str,
    live: bool,
) -> Result<Response, StatusCode> {
    let (file, ty) = tokio::task::spawn_blocking(move || {
        open_site(&std::env::home_dir()?, &key, &scope, &sig, &token, &path)
    })
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
    .ok_or(StatusCode::NOT_FOUND)?;
    // A weak validator lets the sandbox check loaded assets without reading bodies.
    let info = file.metadata().map_err(|_| StatusCode::NOT_FOUND)?;
    let tag = format!(
        "W/\"{}-{}-{}-{}-{}\"",
        info.ino(),
        info.len(),
        info.mtime(),
        info.mtime_nsec(),
        u8::from(live)
    );
    let body = ReaderStream::new(tokio::fs::File::from_std(file));
    let body = if live && ty.starts_with("text/html") {
        // Append only for workspace navigations. The original document and doctype
        // stay intact and standalone downloads are always byte-for-byte unchanged.
        let hook = concat!(
            "\n<script>\n",
            include_str!("../assets/live.js"),
            "\n</script>"
        );
        Body::from_stream(body.chain(stream::once(async move {
            Ok::<_, std::io::Error>(axum::body::Bytes::from_static(hook.as_bytes()))
        })))
    } else {
        Body::from_stream(body)
    };
    Ok(Response::builder()
        .header(header::CONTENT_TYPE,ty)
        .header(header::ETAG,tag)
        .header(header::ACCESS_CONTROL_EXPOSE_HEADERS,"ETag")
        .header(header::CACHE_CONTROL,"private, no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS,"nosniff")
        .header(header::REFERRER_POLICY,"no-referrer")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN,"null")
        .header(header::CONTENT_SECURITY_POLICY,format!("sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors {ancestors}"))
        .body(body).unwrap())
}

pub async fn serve(
    key: &[u8; 32],
    identity: &str,
    signature: &str,
    path: &str,
    headers: &HeaderMap,
    download: bool,
) -> Result<Response, StatusCode> {
    let missing = StatusCode::NOT_FOUND;
    if signature.len() != 64 || !signature.is_ascii() {
        return Err(missing);
    }
    let mut bytes = [0; 32];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte =
            u8::from_str_radix(&signature[index * 2..index * 2 + 2], 16).map_err(|_| missing)?;
    }
    signer(key, identity, path)
        .verify_slice(&bytes)
        .map_err(|_| missing)?;
    let p = Path::new(path);
    let mut file = tokio::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(p)
        .await
        .map_err(|_| missing)?;
    let info = file.metadata().await.map_err(|_| missing)?;
    if !info.is_file() || info.nlink() != 1 || identity != format!("{}-{}", info.dev(), info.ino())
    {
        return Err(missing);
    }
    let size = info.len();
    let mut length = size;
    let mut response = Response::builder().header(header::ACCEPT_RANGES, "bytes");
    if let Some(range) = headers.get(header::RANGE) {
        if size == 0 {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, "bytes */0")],
            )
                .into_response());
        }
        let ranges = range
            .to_str()
            .ok()
            .and_then(|r| http_range_header::parse_range_header(r).ok())
            .and_then(|r| r.validate(size).ok());
        let Some([range]) = ranges.as_deref() else {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{size}"))],
            )
                .into_response());
        };
        let (start, end) = (*range.start(), *range.end());
        if start > end || end >= size {
            return Err(StatusCode::RANGE_NOT_SATISFIABLE);
        }
        file.seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(|_| missing)?;
        length = end - start + 1;
        response = response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"));
    }
    let ty = kind(p);
    let disposition = if download || ty == "application/octet-stream" {
        "attachment"
    } else {
        "inline"
    };
    let name = utf8_percent_encode(
        p.file_name().and_then(|s| s.to_str()).ok_or(missing)?,
        NON_ALPHANUMERIC,
    );
    response
        .header(header::CONTENT_LENGTH, length)
        .header(header::CONTENT_TYPE, ty)
        .header(
            header::CONTENT_DISPOSITION,
            format!("{disposition}; filename*=UTF-8''{name}"),
        )
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        )
        .body(Body::from_stream(ReaderStream::new(file.take(length))))
        .map_err(|_| missing)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_site_does_not_broaden_automatic_links() -> Result<()> {
        let home = std::env::temp_dir()
            .canonicalize()?
            .join(format!("picker-explicit-{}", std::process::id()));
        let dir = home.join("Garden/demo");
        std::fs::create_dir_all(&dir)?;
        let entry = dir.join("index.html");
        std::fs::write(&entry, "demo")?;
        std::fs::write(dir.join("demo.js"), "demo")?;
        let key = [3; 32];
        let path = entry.to_str().unwrap();
        assert!(describe(&home, &key, path).is_none());
        let site = describe_path(&home, &key, path, true).unwrap();
        let parts = site["site"]
            .as_str()
            .unwrap()
            .split('/')
            .collect::<Vec<_>>();
        let open = |rel| open_site(&home, &key, parts[2], parts[3], parts[4], rel);
        assert!(open("demo.js").is_some());
        assert!(open("../outside.js").is_none());
        std::fs::rename(&dir, home.join("moved"))?;
        std::fs::create_dir(&dir)?;
        std::fs::write(&entry, "replacement")?;
        assert!(open("index.html").is_none());
        std::fs::remove_dir_all(home)?;
        Ok(())
    }

    #[test]
    fn html_capabilities_stay_in_the_artifact_directory() {
        let home = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("picker-site-{}", std::process::id()));
        let dir = home.join("Agents/artifacts/page");
        std::fs::create_dir_all(dir.join("assets")).unwrap();
        let index = dir.join("index.html");
        std::fs::write(&index, "demo").unwrap();
        std::fs::write(dir.join("assets/demo.js"), "ok").unwrap();
        std::os::unix::fs::symlink("assets", dir.join("alias")).unwrap();
        let key = [1; 32];
        let file = describe(&home, &key, index.to_str().unwrap()).unwrap();
        let url = file["site"]
            .as_str()
            .unwrap()
            .split('/')
            .collect::<Vec<_>>();
        let open = |path| open_site(&home, &key, url[2], url[3], url[4], path);
        assert!(open("index.html").is_some());
        assert!(open("assets/demo.js").is_some());
        for path in [
            "../demo.js",
            "alias/demo.js",
            ".env",
            "assets/../index.html",
            "/index.html",
        ] {
            assert!(open(path).is_none());
        }
        assert!(open_site(&home, &[2; 32], url[2], url[3], url[4], "index.html").is_none());
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn standalone_site_does_not_follow_replacements() -> Result<()> {
        let home = std::env::temp_dir()
            .canonicalize()?
            .join(format!("picker-single-{}", std::process::id()));
        let dir = home.join("Downloads");
        std::fs::create_dir_all(&dir)?;
        let entry = dir.join("report.html");
        let other = dir.join("other.html");
        std::fs::write(&entry, "original")?;
        std::fs::write(&other, "replacement")?;
        let key = [1; 32];
        let file = describe(&home, &key, entry.to_str().unwrap()).unwrap();
        let url: Vec<_> = file["site"].as_str().unwrap().split('/').collect();
        let open = |path| open_site(&home, &key, url[2], url[3], url[4], path);
        assert!(open("report.html").is_some());
        assert!(open("other.html").is_none());
        std::fs::rename(other, entry)?;
        assert!(open("report.html").is_none());
        std::fs::remove_dir_all(home)?;
        Ok(())
    }

    #[tokio::test]
    async fn signed_files_are_scoped_and_seekable() -> Result<()> {
        let home = std::env::temp_dir()
            .canonicalize()?
            .join(format!("picker-files-{}", std::process::id()));
        std::fs::create_dir(&home)?;
        let dir = home.join("Downloads");
        std::fs::create_dir(&dir)?;
        let path = dir.join("hello world.mp3");
        std::fs::write(&path, b"0123456789")?;
        let path = path.to_str().unwrap();
        let key = [33; 32];
        let link = format!("![sample]({})", path.replace(' ', "%20"));
        let mut frame = json!({"messages":[{"label":"You","text":link},{"label":"Pi","text":format!("`{link}`")}]});
        annotate(&mut frame, &home, &key, &Value::Null);
        assert_eq!(frame["files"], json!({}));
        let mut partial = json!({"live":link.trim_end_matches(')')});
        annotate(&mut partial, &home, &key, &Value::Null);
        assert_eq!(partial["preview_files"], json!({}));
        let mut live = json!({"live":link});
        annotate(&mut live, &home, &key, &Value::Null);
        assert!(live.get("files").is_none());
        frame["messages"][1]["text"] = link.into();
        annotate(&mut frame, &home, &key, &Value::Null);
        assert_eq!(live["preview_files"], frame["files"]);
        let mut next = json!({"live":format!("{} more",live["live"].as_str().unwrap())});
        annotate(&mut next, &home, &[0; 32], &live["preview_files"]);
        assert_eq!(next["preview_files"], frame["files"]);
        next["live"] = json!("no references");
        annotate(&mut next, &home, &key, &live["preview_files"]);
        assert_eq!(next["preview_files"], json!({}));
        for prefix in ["[Download][R]", "![Preview][r]", "![r][]"] {
            let url = path.replace(' ', "%20");
            let mut reference = json!({"messages":[{"label":"Pi","text":format!("{prefix}\n\n[r]: {url}\n[r]: /missing")} ]});
            annotate(&mut reference, &home, &key, &Value::Null);
            assert_eq!(reference["files"], frame["files"]);
        }
        let file = &frame["files"][path];
        assert_eq!(file["type"], "audio/mpeg");
        let parts = file["url"]
            .as_str()
            .unwrap()
            .split('?')
            .next()
            .unwrap()
            .split('/')
            .collect::<Vec<_>>();
        let (identity, sig) = (parts[2], parts[3]);
        let mut headers = HeaderMap::new();
        headers.insert(header::RANGE, "bytes=3-6".parse()?);
        let res = serve(&key, identity, sig, path, &headers, false)
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(res.headers()[header::CONTENT_RANGE], "bytes 3-6/10");
        assert_eq!(
            axum::body::to_bytes(res.into_body(), 10).await?.as_ref(),
            b"3456"
        );
        assert!(
            serve(&key, identity, sig, "/etc/passwd", &headers, false)
                .await
                .is_err()
        );
        assert!(
            serve(&[0; 32], identity, sig, path, &headers, false)
                .await
                .is_err()
        );
        headers.insert(header::RANGE, "bytes=999-".parse()?);
        assert_eq!(
            serve(&key, identity, sig, path, &headers, false)
                .await
                .unwrap()
                .status(),
            416
        );
        assert!(!allowed(&home, &dir.join("../.ssh/key")));
        assert!(!allowed(
            &home,
            &home.join(".local/state/zmx-threads/files.key")
        ));
        std::fs::rename(path, dir.join("old"))?;
        std::os::unix::fs::symlink(dir.join("old"), path)?;
        assert!(describe(&home, &key, path).is_none());
        assert!(
            serve(&key, identity, sig, path, &headers, false)
                .await
                .is_err()
        );
        std::fs::remove_dir_all(home)?;
        Ok(())
    }
}

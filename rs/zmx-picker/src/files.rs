use anyhow::{Result, ensure};
use axum::{
    body::Body,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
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

fn describe(home: &Path, key: &[u8; 32], path: &str) -> Option<Value> {
    let p = Path::new(path);
    if !allowed(home, p) || p.canonicalize().ok()? != p {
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
    Some(
        json!({"url":format!("/files/{identity}/{mac:x}?path={encoded}"),"name":p.file_name()?.to_str()?,"type":kind(p),"size":info.len()}),
    )
}

// Run on the session host, before the watch stream crosses SSH. No browser-supplied path is signed.
pub fn annotate(frame: &mut Value, home: &Path, key: &[u8; 32]) {
    let Some(messages) = frame["messages"].as_array_mut() else {
        return;
    };
    let mut files = serde_json::Map::new();
    for message in messages {
        if message["label"] != "Pi" {
            continue;
        }
        let Some(text) = message["text"]
            .as_str()
            .filter(|s| s.contains("](") || s.contains("]:"))
        else {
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
                && let Some(file) = describe(home, key, &path)
            {
                files.insert(path.into_owned(), file);
            }
        }
    }
    frame["files"] = Value::Object(files);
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
        annotate(&mut frame, &home, &key);
        assert_eq!(frame["files"], json!({}));
        frame["messages"][1]["text"] = link.into();
        annotate(&mut frame, &home, &key);
        for prefix in ["[Download][R]", "![Preview][r]", "![r][]"] {
            let url = path.replace(' ', "%20");
            let mut reference = json!({"messages":[{"label":"Pi","text":format!("{prefix}\n\n[r]: {url}\n[r]: /missing")} ]});
            annotate(&mut reference, &home, &key);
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

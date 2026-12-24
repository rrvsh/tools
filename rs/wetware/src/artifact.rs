use crate::agent::Snapshot;
use anyhow::{Result, ensure};
use axum::{
    http::header,
    response::{IntoResponse, Response},
};
use std::{
    env,
    ffi::CString,
    fs::File,
    io::Read,
    os::fd::{AsRawFd, FromRawFd},
    os::unix::fs::OpenOptionsExt,
    path::{Component, Path},
    process::Stdio,
};
use tokio::{io::AsyncWriteExt, process::Command};

const LIMIT: u64 = 32 * 1024 * 1024;

// Walk beneath the artifact directory one descriptor at a time. A symlink
// swap between checking a path and opening it must not escape this root.
fn read(root: &Path, path: &Path) -> Result<Vec<u8>> {
    let mut file = File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(root)?;
    for part in path.strip_prefix(root)?.components() {
        let Component::Normal(value) = part else {
            anyhow::bail!("invalid component")
        };
        let name = CString::new(value.as_encoded_bytes())?;
        // SAFETY: the parent descriptor and NUL-terminated name live through openat.
        let fd = unsafe {
            libc::openat(
                file.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        // SAFETY: openat returned a newly owned descriptor.
        file = unsafe { File::from_raw_fd(fd) };
    }
    let meta = file.metadata()?;
    ensure!(meta.is_file() && meta.len() <= LIMIT);
    let mut data = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut data)?;
    ensure!(data.len() as u64 <= LIMIT);
    Ok(data)
}

pub async fn local(path: String, view: Snapshot) -> Result<Response> {
    let reference = format!("]({path})");
    let angled = format!("](<{path}>)");
    ensure!(view.turns.iter().any(|turn| turn.role == "assistant"
        && (turn.text.contains(&reference) || turn.text.contains(&angled))));
    let root = env::home_dir().unwrap().join("Agents/artifacts");
    let file = path.clone();
    let data = tokio::task::spawn_blocking(move || read(&root, Path::new(&file))).await??;
    Ok(response(&path, data))
}

pub async fn peer(origin: &str, agent: &str, path: &str) -> Result<Response> {
    let mut child = Command::new("curl")
        .kill_on_drop(true)
        .args([
            "-q",
            "--silent",
            "--fail",
            "--noproxy",
            "*",
            "--max-time",
            "20",
            "--max-filesize",
            &LIMIT.to_string(),
            "--get",
            "--data-urlencode",
            "path@-",
            "-w",
            "%{http_code}",
        ])
        .arg(format!("{origin}/file-local/{agent}"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(path.as_bytes())
        .await?;
    let mut output = child.wait_with_output().await?;
    ensure!(output.status.success() && output.stdout.ends_with(b"200"));
    output.stdout.truncate(output.stdout.len() - 3);
    Ok(response(path, output.stdout))
}

fn response(path: &str, data: Vec<u8>) -> Response {
    let ext = Path::new(path)
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "gif" => "image/gif",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "ogg" => "audio/ogg",
        "html" | "htm" => "text/html; charset=utf-8",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    };
    let mut response = ([(header::CONTENT_TYPE, mime)], data).into_response();
    // The sandbox also applies if the user opens a preview in its own tab.
    response.headers_mut().insert(header::CONTENT_SECURITY_POLICY,
        "sandbox allow-scripts; default-src 'none'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'".parse().unwrap());
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_regular_files_below_root() {
        let root = env::temp_dir().join(format!("wetware-read-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("example"), "ok").unwrap();
        std::os::unix::fs::symlink(&root, root.join("link")).unwrap();
        File::create(root.join("oversized"))
            .unwrap()
            .set_len(LIMIT + 1)
            .unwrap();
        assert!(read(&root.join("link"), &root.join("link/example")).is_err());
        assert_eq!(read(&root, &root.join("example")).unwrap(), b"ok");
        for path in [
            root.clone(),
            root.join("link/example"),
            root.join("oversized"),
            root.join("../example"),
            root.with_extension("sibling"),
        ] {
            assert!(read(&root, &path).is_err());
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}

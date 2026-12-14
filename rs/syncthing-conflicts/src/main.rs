use regex_automata::meta::Regex;
use rustix::fd::{AsFd, OwnedFd};
use rustix::fs::{self, Dir, FileType, Mode, OFlags};
use rustix::io::{Errno, Result};
use std::ffi::OsStr;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::process::ExitCode;
use std::sync::LazyLock;

#[cfg(test)]
mod tests;

// Fixed IDs and scope from nix/profiles/development.nix, never from daemon config or CLI paths.
const COMMON: &[(&str, &str)] = &[
    ("agents", "Agents"),
    ("pi-sessions", ".pi/agent/sessions"),
    ("obsidian", "Garden/obsidian"),
];
const MUSIC: &[(&str, &str)] = &[("music-mine", "Music/Mine"), ("music-dj", "Music/DJ")];
const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

// Open one component relative to its pinned parent, including the ancestors of each root.
fn child(parent: impl AsFd, name: &OsStr) -> Result<OwnedFd> {
    #[cfg(target_os = "linux")]
    {
        use fs::ResolveFlags;
        fs::openat2(
            parent,
            name,
            DIRECTORY,
            Mode::empty(),
            ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
        )
    }
    #[cfg(target_os = "macos")]
    {
        let fd = fs::openat(&parent, name, DIRECTORY, Mode::empty())?;
        if fs::fstat(&fd)?.st_dev != fs::fstat(parent)?.st_dev {
            return Err(Errno::XDEV);
        }
        Ok(fd)
    }
}

fn root(home: &OwnedFd, path: &str) -> Result<OwnedFd> {
    let mut dir = rustix::io::dup(home)?;
    for component in Path::new(path) {
        dir = child(&dir, component)?;
    }
    Ok(dir)
}

fn excluded(folder: &str, parent: &Path, name: &OsStr) -> bool {
    matches!(name.as_bytes(), b".stfolder" | b".stversions")
        || (folder == "agents"
            && (matches!(
                name.as_bytes(),
                b".cargo-home" | b".venv" | b"node_modules" | b"target"
            ) || matches!(
                parent.join(name).as_os_str().as_bytes(),
                b".session-drain" | b"worktrees" | b"research/lumen" | b"artifacts/sessions"
            )))
}

fn conflict(name: &[u8]) -> bool {
    // The stem may be empty (dotfiles) or non-UTF-8. Older copies lack the device suffix.
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::builder()
            .syntax(regex_automata::util::syntax::Config::new().utf8(false))
            .build(r"(?-u)\.sync-conflict-[0-9]{8}-[0-9]{6}(?:-[A-Z0-9]{7})?(?:\.[^.]*)?\z")
            .unwrap()
    });
    !(name.ends_with(b".tmp")
        && (name.starts_with(b".syncthing.") || name.starts_with(b"~syncthing~")))
        && PATTERN.is_match(name)
}

#[derive(Default)]
struct Counts {
    conflicts: usize,
    ignored_cleanup: usize,
    errors: usize,
}

impl std::fmt::Display for Counts {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "conflicts={} ignored_cleanup={} errors={}",
            self.conflicts, self.ignored_cleanup, self.errors
        )
    }
}

impl Counts {
    fn visit(&mut self, folder: &str, parent: &Path, fd: OwnedFd) -> Result<()> {
        // Bound stack and descriptor use even on pathological input; never report a clean scan on truncation.
        if parent.components().count() > 128 {
            return Err(Errno::OVERFLOW);
        }
        let mut dir = Dir::new(fd)?;
        while let Some(entry) = dir.read() {
            let entry = entry?;
            let name = OsStr::from_bytes(entry.file_name().to_bytes());
            if matches!(name.as_bytes(), b"." | b"..") {
                continue;
            }
            match entry.file_type() {
                FileType::Directory if !excluded(folder, parent, name) => {
                    let next = child(dir.fd()?, name);
                    if next
                        .and_then(|fd| self.visit(folder, &parent.join(name), fd))
                        .is_err()
                    {
                        self.errors += 1;
                    }
                }
                FileType::RegularFile if conflict(name.as_bytes()) => {
                    if folder == "pi-sessions"
                        && parent.ends_with("subagent-artifacts")
                        && name.as_bytes().starts_with(b".sync-conflict-")
                        && name.as_bytes().ends_with(b".last-cleanup")
                    {
                        self.ignored_cleanup += 1;
                    } else {
                        self.conflicts += 1;
                    }
                }
                FileType::Unknown => self.errors += 1,
                _ => {}
            }
        }
        Ok(())
    }
}

fn report(home: &OwnedFd, music: bool) -> (String, u8) {
    let mut output = String::new();
    let mut total = Counts::default();
    for &(folder, path) in COMMON.iter().chain(if music { MUSIC } else { &[] }) {
        let Ok(fd) = root(home, path) else {
            output.push_str(&format!("{folder} unavailable=root\n"));
            total.errors += 1;
            continue;
        };
        // A missing marker may mean this is not the synced tree anymore.
        if child(&fd, OsStr::new(".stfolder")).is_err() {
            output.push_str(&format!("{folder} unavailable=marker\n"));
            total.errors += 1;
            continue;
        }
        let mut counts = Counts::default();
        if counts.visit(folder, Path::new(""), fd).is_err() {
            counts.errors += 1;
        }
        output.push_str(&format!("{folder} {counts}\n"));
        total.conflicts += counts.conflicts;
        total.ignored_cleanup += counts.ignored_cleanup;
        total.errors += counts.errors;
    }
    output.push_str(&format!("total {total}\n"));
    let status = if total.errors != 0 {
        2
    } else {
        u8::from(total.conflicts != 0)
    };
    (output, status)
}

fn local_report() -> Result<(String, u8)> {
    let system = rustix::system::uname();
    let host = system
        .nodename()
        .to_bytes()
        .split(|&c| c == b'.')
        .next()
        .unwrap_or_default();
    let music = match (std::env::consts::OS, host) {
        ("linux", b"nemesis") | ("macos", b"alpha") => true,
        ("macos", b"kikir") => false,
        _ => return Err(Errno::INVAL),
    };
    #[cfg(target_os = "linux")]
    let users = child(fs::open("/", DIRECTORY, Mode::empty())?, OsStr::new("home"))?;
    #[cfg(target_os = "macos")]
    let users = fs::open("/Users", DIRECTORY, Mode::empty())?;
    let home = child(&users, OsStr::new("rafiq"))?;
    Ok(report(&home, music))
}

fn main() -> ExitCode {
    match local_report() {
        Ok((output, status)) => {
            print!("{output}");
            ExitCode::from(status)
        }
        Err(_) => {
            eprintln!(
                "Syncthing conflict check unavailable: unsupported host or inaccessible home"
            );
            ExitCode::from(2)
        }
    }
}

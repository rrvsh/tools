use super::*;
use std::fs::{create_dir_all, remove_dir, write};
use std::os::unix::fs::symlink;
use tempfile::{TempDir, tempdir};

fn fixture() -> (TempDir, OwnedFd) {
    let home = tempdir().unwrap();
    for (_, path) in COMMON.iter().chain(MUSIC) {
        create_dir_all(home.path().join(path).join(".stfolder")).unwrap();
    }
    let fd = fs::open(home.path(), DIRECTORY, Mode::empty()).unwrap();
    (home, fd)
}

const COPY: &str = "secret.sync-conflict-20261214-123456-ABC2DEF.md";
const CLEANUP: &str = ".sync-conflict-20261214-123456-ABC2DEF.last-cleanup";

#[test]
fn conflict_names() {
    assert!(conflict(COPY.as_bytes()));
    assert!(conflict(CLEANUP.as_bytes()));
    assert!(conflict(b"\xff.sync-conflict-20261214-123456-ABC2DEF"));
    assert!(conflict(b"archive.tar.sync-conflict-20261214-123456.gz"));
    assert!(!conflict(b"not.sync-conflict-a-copy.txt"));
    assert!(!conflict(
        b".syncthing.a.sync-conflict-20261214-123456-ABC2DEF.tmp"
    ));
    assert!(!conflict(
        b"~syncthing~a.sync-conflict-20261214-123456-ABC2DEF.tmp"
    ));
}

#[test]
fn report_is_aggregate_only_and_host_scoped() {
    let (home, fd) = fixture();
    for dir in [
        "Music/DJ",
        "Music/Mine",
        "Agents/private\nname",
        "Garden/obsidian",
    ] {
        let path = home.path().join(dir);
        create_dir_all(&path).unwrap();
        write(path.join(COPY), "sensitive").unwrap();
    }
    let sessions = home.path().join(".pi/agent/sessions");
    let artifacts = sessions.join("project/subagent-artifacts");
    create_dir_all(&artifacts).unwrap();
    write(artifacts.join(CLEANUP), "").unwrap();
    write(sessions.join(CLEANUP), "").unwrap();
    let (text, status) = report(&fd, false);
    assert_eq!(status, 1);
    assert_eq!(
        text,
        concat!(
            "agents conflicts=1 ignored_cleanup=0 errors=0\n",
            "pi-sessions conflicts=1 ignored_cleanup=1 errors=0\n",
            "obsidian conflicts=1 ignored_cleanup=0 errors=0\n",
            "total conflicts=3 ignored_cleanup=1 errors=0\n"
        )
    );
    assert!(
        report(&fd, true)
            .0
            .ends_with("total conflicts=5 ignored_cleanup=1 errors=0\n")
    );
}

#[test]
fn ignored_copies_links_and_metadata_do_not_raise_an_alert() {
    let (home, fd) = fixture();
    let agents = home.path().join("Agents");
    for dir in [
        ".stversions",
        ".stfolder",
        "worktrees",
        "artifacts/sessions",
        "nested/target",
    ] {
        create_dir_all(agents.join(dir)).unwrap();
        write(agents.join(dir).join(COPY), "").unwrap();
    }
    let outside = home.path().join("outside");
    create_dir_all(&outside).unwrap();
    write(outside.join(COPY), "").unwrap();
    symlink(&outside, agents.join("link")).unwrap();
    symlink(outside.join(COPY), agents.join(COPY)).unwrap();
    symlink(&agents, agents.join("cycle")).unwrap();
    let artifacts = home.path().join(".pi/agent/sessions/subagent-artifacts");
    create_dir_all(&artifacts).unwrap();
    write(artifacts.join(CLEANUP), "").unwrap();
    let (text, status) = report(&fd, true);
    assert_eq!(status, 0);
    assert!(text.ends_with("total conflicts=0 ignored_cleanup=1 errors=0\n"));
}

#[test]
fn unsafe_or_missing_roots_are_incomplete_not_clean() {
    let (home, fd) = fixture();
    let base = home.path();
    write(base.join("Music/Mine").join(COPY), "").unwrap();
    for dir in ["Agents", ".pi"] {
        std::fs::rename(base.join(dir), base.join(format!("hidden-{dir}"))).unwrap();
        symlink(base.join(format!("hidden-{dir}")), base.join(dir)).unwrap();
    }
    remove_dir(base.join("Garden/obsidian/.stfolder")).unwrap();
    let (text, status) = report(&fd, true);
    assert_eq!(status, 2);
    assert!(text.starts_with(
        "agents unavailable=root\npi-sessions unavailable=root\nobsidian unavailable=marker\n"
    ));
    assert!(text.ends_with("total conflicts=1 ignored_cleanup=0 errors=3\n"));
}

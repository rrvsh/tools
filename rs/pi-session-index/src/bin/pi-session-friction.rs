use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::DateTime;
use rustix::fs::{AtFlags, Dir, FileType, Mode, OFlags, open, openat, statat};
use serde::de::{MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer, Serialize};

const DAYS: i64 = 7;
const MAX_ENTRIES: usize = 16_384;
const MAX_FILES: usize = 64;
const MAX_FILE: u64 = 16 * 1024 * 1024;
const MAX_LINE: u64 = 512 * 1024;
const TOOLS: &[&str] = &["bash", "edit", "find", "grep", "ls", "read", "write"];

#[derive(Default, Serialize)]
struct Report {
    days: i64,
    sessions: usize,
    inventory_limited: bool,
    skipped_files: usize,
    skipped_lines: usize,
    tools: BTreeMap<&'static str, Counts>,
}

#[derive(Default, Serialize)]
struct Counts {
    results: usize,
    errors: usize,
    sessions_with_errors: usize,
    consecutive_errors: usize,
}

// Serde also accepts positional arrays for structs. Pi records must have named fields.
struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ObjectVisitor<T>(std::marker::PhantomData<T>);

        impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
            type Value = Object<T>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("a Pi JSON object")
            }

            fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Self::Value, M::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }

        deserializer.deserialize_map(ObjectVisitor(std::marker::PhantomData))
    }
}

// Never deserialize content, arguments, details, labels or the indexer's search text.
#[derive(Deserialize)]
struct Header {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    cwd: String,
    #[serde(rename = "parentSession")]
    parent_session: Option<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "type")]
    kind: String,
    timestamp: Option<String>,
    message: Option<Object<Message>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    role: String,
    tool_name: Option<String>,
    is_error: Option<bool>,
}

fn main() -> ExitCode {
    let Some(home) = env::home_dir() else {
        return ExitCode::FAILURE;
    };
    if env::args_os().len() != 1
        || !matches!(home.parent(), Some(p) if p == Path::new("/home") || p == Path::new("/Users"))
    {
        eprintln!("pi-session-friction takes no arguments and requires a local home directory");
        return ExitCode::FAILURE;
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    match scan(&home, now) {
        Ok(report) => {
            let mut stdout = io::stdout().lock();
            if serde_json::to_writer_pretty(&mut stdout, &report).is_err()
                || writeln!(stdout).is_err()
            {
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
        Err(_) => {
            // OS errors and JSON diagnostics can include paths or session data.
            eprintln!("Could not read local Pi sessions");
            ExitCode::FAILURE
        }
    }
}

fn guest_marker(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        "windows", "win11", "win10", "win32", "zagreus", "guest", "wsl", "\\", ":",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
        || lower
            .split(['/', '-', '_', '.'])
            .any(|part| matches!(part, "win" | "vm" | "mnt"))
}

fn workspace(cwd: &str) -> String {
    format!("--{}--", cwd.trim_start_matches('/').replace('/', "-"))
}

// Resolve one component per descriptor: O_NOFOLLOW alone only checks the final component.
const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);

fn local_directory(parent: &File, name: &str) -> io::Result<File> {
    let dir = File::from(openat(parent, name, DIRECTORY, Mode::empty())?);
    if dir.metadata()?.dev() != parent.metadata()?.dev() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(dir)
}

fn scan(home: &Path, now: i64) -> io::Result<Report> {
    let home_str = home.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    if !home.is_absolute() || guest_marker(home_str) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut root = File::from(open("/", DIRECTORY, Mode::empty())?);
    for part in home.components().skip(1) {
        let Component::Normal(name) = part else {
            return Err(io::ErrorKind::InvalidInput.into());
        };
        root = openat(&root, name, DIRECTORY, Mode::empty())?.into();
    }
    let device = root.metadata()?.dev();
    for name in [".pi", "agent", "sessions"] {
        root = local_directory(&root, name)?;
    }

    let mut report = Report {
        days: DAYS,
        ..Report::default()
    };
    let cutoff = now - DAYS * 86_400;
    let mut prefix = workspace(home_str);
    prefix.pop(); // Keep one separator to match the home itself and workspaces below it.
    let mut candidates = Vec::new();
    let mut remaining = MAX_ENTRIES;
    'inventory: for dir in Dir::read_from(&root)? {
        if remaining == 0 {
            break;
        }
        remaining -= 1;
        let dir = dir?;
        let Ok(group) = dir.file_name().to_str() else {
            continue;
        };
        if !group.starts_with(&prefix) || !group.ends_with("--") || guest_marker(group) {
            continue;
        }
        let Ok(folder) = local_directory(&root, group) else {
            continue;
        };
        for entry in Dir::read_from(&folder)? {
            if remaining == 0 {
                break 'inventory;
            }
            remaining -= 1;
            let entry = entry?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if !name.ends_with(".jsonl")
                || name.starts_with('.')
                || name.contains(".sync-conflict-")
                || guest_marker(name)
            {
                continue;
            }
            let Ok(stat) = statat(&folder, name, AtFlags::SYMLINK_NOFOLLOW) else {
                continue;
            };
            if FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile
                && (cutoff..=now).contains(&stat.st_mtime)
            {
                candidates.push((
                    (stat.st_mtime, stat.st_mtime_nsec),
                    group.to_owned(),
                    name.to_owned(),
                ));
            }
        }
    }
    report.inventory_limited = remaining == 0;
    candidates.sort_unstable();
    report.skipped_files = candidates.len().saturating_sub(MAX_FILES);
    for (_, group, name) in candidates.into_iter().rev().take(MAX_FILES) {
        let file = local_directory(&root, &group).and_then(|folder| {
            Ok(File::from(openat(
                folder,
                name,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            )?))
        });
        let Ok(file) = file else {
            report.skipped_files += 1;
            continue;
        };
        let meta = file.metadata()?;
        if !meta.is_file()
            || meta.dev() != device
            || meta.nlink() != 1
            || meta.len() > MAX_FILE
            || !(cutoff..=now).contains(&meta.mtime())
        {
            report.skipped_files += 1;
            continue;
        }
        let mut reader = BufReader::new(file.take(meta.len()));
        let mut line = Vec::new();
        reader
            .by_ref()
            .take(MAX_LINE + 1)
            .read_until(b'\n', &mut line)?;
        let header = serde_json::from_slice::<Object<Header>>(&line);
        // Forks can carry copied results, including history from a different machine.
        if line.len() as u64 > MAX_LINE
            || !header.is_ok_and(|Object(h)| {
                h.kind == "session"
                    && !h.id.is_empty()
                    && h.parent_session.is_none()
                    && Path::new(&h.cwd).starts_with(home)
                    && !h.cwd.split('/').any(|p| p == "..")
                    && !guest_marker(&h.cwd)
                    && workspace(&h.cwd) == group
            })
        {
            report.skipped_files += 1;
            continue;
        }
        report.sessions += 1;
        report.count_results(reader, cutoff, now)?;
    }
    Ok(report)
}

impl Report {
    fn count_results(&mut self, mut reader: impl BufRead, cutoff: i64, now: i64) -> io::Result<()> {
        let mut previous = None;
        let mut failed = HashSet::new();
        let mut line = Vec::new();
        loop {
            line.clear();
            let n = reader
                .by_ref()
                .take(MAX_LINE + 1)
                .read_until(b'\n', &mut line)?;
            if n == 0 {
                break;
            }
            if n as u64 > MAX_LINE {
                if !line.ends_with(b"\n") {
                    reader.skip_until(b'\n')?;
                }
                previous = None;
                self.skipped_lines += 1;
                continue;
            }
            let Ok(Object(entry)) = serde_json::from_slice::<Object<Entry>>(&line) else {
                previous = None;
                self.skipped_lines += 1;
                continue;
            };
            if entry.kind == "session" {
                self.skipped_lines += 1;
                break;
            }
            if entry.kind != "message" {
                continue;
            }
            let Some(Object(msg)) = entry.message else {
                previous = None;
                self.skipped_lines += 1;
                continue;
            };
            if msg.role == "user" {
                previous = None;
            }
            if msg.role != "toolResult" {
                continue;
            }
            let time = entry
                .timestamp
                .and_then(|s| DateTime::parse_from_rfc3339(&s).ok());
            let (Some(time), Some(name), Some(error)) = (time, msg.tool_name, msg.is_error) else {
                previous = None;
                self.skipped_lines += 1;
                continue;
            };
            if !(cutoff..=now).contains(&time.timestamp()) {
                previous = None;
                continue;
            }
            let tool = TOOLS.iter().copied().find(|&tool| tool == name);
            let key = tool.unwrap_or("other");
            let counts = self.tools.entry(key).or_default();
            counts.results += 1;
            if error {
                counts.errors += 1;
                counts.sessions_with_errors += usize::from(failed.insert(key));
                // Unknown names may refer to unrelated tools, so never infer repeats for them.
                counts.consecutive_errors += usize::from(tool.is_some() && previous == tool);
            }
            previous = if error { tool } else { None };
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;
    use std::time::Duration;

    const NOW: i64 = 1_767_225_600;

    fn result(tool: &str, error: bool) -> String {
        let entry = json!({"type":"message", "timestamp":"2026-01-01T00:00:00Z", "message":{
            "role":"toolResult", "toolName":tool, "isError":error, "content":"PRIVATE",
            "details":{"command":"PRIVATE"}, "toolCallId":"PRIVATE"}});
        format!("{entry}\n")
    }

    #[test]
    fn emits_only_fixed_aggregates_and_resets_runs_between_turns_and_files() {
        let mut report = Report {
            days: DAYS,
            ..Report::default()
        };
        let error = result("bash", true);
        let user =
            "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"PRIVATE\"}}\n";
        let body = [
            "{\"type\":\"label\",\"label\":\"PRIVATE\"}\n", &error,
            "{\"type\":\"message\",\"message\":{\"role\":\"assistant\",\"arguments\":\"PRIVATE\"}}\n",
            &error, user, &error, &result("bash", false), &error,
            &result("/PRIVATE", true), &result("PRIVATE", true), &error,
        ].concat();
        report.count_results(body.as_bytes(), NOW - 1, NOW).unwrap();
        report
            .count_results(error.as_bytes(), NOW - 1, NOW)
            .unwrap();
        assert_eq!(
            serde_json::to_value(&report.tools).unwrap(),
            json!({
                "bash": {"results":7,"errors":6,"sessions_with_errors":2,"consecutive_errors":1},
                "other": {"results":2,"errors":2,"sessions_with_errors":1,"consecutive_errors":0}
            })
        );
        assert!(!serde_json::to_string(&report).unwrap().contains("PRIVATE"));
    }

    #[test]
    fn ignores_non_results_bad_records_and_out_of_window_results() {
        let mut report = Report::default();
        let error = result("read", true);
        let body = [
            error.clone(),
            error.replace("2026-01-01", "2025-12-01"),
            error.replace("2026-01-01", "2026-02-01"),
            error.replace("toolResult", "bashExecution"),
            error.replace("\"type\":\"message\"", "\"type\":\"custom\""),
            error.replace("true", "\"true\""),
            "PRIVATE\n".into(),
            "x".repeat(MAX_LINE as usize + 1) + &error,
            error,
        ]
        .concat();
        report.count_results(body.as_bytes(), NOW - 1, NOW).unwrap();
        assert_eq!(report.tools["read"].results, 2);
        assert_eq!(report.tools["read"].consecutive_errors, 0);
        assert_eq!(report.skipped_lines, 3);
    }

    fn fixture() -> (PathBuf, PathBuf, String) {
        let temp = env::temp_dir().canonicalize().unwrap();
        // Parallel tests can read the same timestamp on Darwin. Reserve each home atomically.
        let mut nonce = 0;
        let home = loop {
            let path = temp.join(format!("pi-friction-{}-{nonce}", std::process::id()));
            match fs::create_dir(&path) {
                Ok(()) => break path,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => nonce += 1,
                Err(e) => panic!("create fixture home: {e}"),
            }
        };
        let group = home
            .join(".pi/agent/sessions")
            .join(workspace(home.to_str().unwrap()));
        fs::create_dir_all(&group).unwrap();
        let header = json!({"type":"session","id":"PRIVATE","cwd":home});
        (home, group, format!("{header}\n{}", result("edit", true)))
    }

    fn write(path: &Path, body: &str, modified: i64) {
        fs::write(path, body).unwrap();
        File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(modified as u64))
            .unwrap();
    }

    #[test]
    fn rejects_guest_headers_forks_hidden_copies_and_symlinks_at_every_level() {
        let (home, group, body) = fixture();
        let sessions = group.parent().unwrap();
        let target = home.join("outside.jsonl");
        write(&target, &body, NOW);
        symlink(&target, group.join("link.jsonl")).unwrap();
        let other = home.join("other");
        fs::create_dir(&other).unwrap();
        write(
            &other.join("external.jsonl"),
            &body.replace(home.to_str().unwrap(), other.to_str().unwrap()),
            NOW,
        );
        symlink(&other, sessions.join(workspace(other.to_str().unwrap()))).unwrap();
        write(&group.join("windows.jsonl"), &body, NOW);
        write(&group.join(".hidden.jsonl"), &body, NOW);
        write(&group.join("a.sync-conflict-b.jsonl"), &body, NOW);
        write(
            &group.join("drive.jsonl"),
            &body.replace(home.to_str().unwrap(), "C:/project"),
            NOW,
        );
        write(
            &group.join("fork.jsonl"),
            &body.replacen("{", "{\"parentSession\":\"PRIVATE\",", 1),
            NOW,
        );
        for sub in ["Windows", "ZAGREUS", "guest", "wsl", "vm", "win", "mnt"] {
            let cwd = home.join(sub);
            let dir = sessions.join(workspace(cwd.to_str().unwrap()));
            fs::create_dir(&dir).unwrap();
            write(
                &dir.join("a.jsonl"),
                &body.replace(home.to_str().unwrap(), cwd.to_str().unwrap()),
                NOW,
            );
        }
        write(&group.join("ok.jsonl"), &body, NOW);
        let report = scan(&home, NOW).unwrap();
        assert_eq!(report.sessions, 1);
        assert_eq!(report.tools["edit"].errors, 1);
        assert_eq!(report.skipped_files, 2);
        let moved = home.join("moved");
        fs::rename(home.join(".pi"), &moved).unwrap();
        symlink(&moved, home.join(".pi")).unwrap();
        assert!(scan(&home, NOW).is_err());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn requires_named_fields_in_headers_entries_and_messages() {
        let (home, group, body) = fixture();
        let header = json!(["session", "PRIVATE", home, null]);
        write(
            &group.join("array.jsonl"),
            &format!("{header}\n{}", result("read", true)),
            NOW,
        );
        let message = json!(["toolResult", "bash", true]);
        let entry = json!([
            "message", "2026-01-01T00:00:00Z",
            {"role":"toolResult", "toolName":"bash", "isError":true}
        ]);
        let nested =
            json!({"type":"message", "timestamp":"2026-01-01T00:00:00Z", "message":message});
        write(
            &group.join("ok.jsonl"),
            &format!("{body}{entry}\n{nested}\n"),
            NOW,
        );
        let report = scan(&home, NOW).unwrap();
        fs::remove_dir_all(home).unwrap();
        assert_eq!(report.sessions, 1);
        assert_eq!(report.skipped_files, 1);
        assert_eq!(report.skipped_lines, 2);
        assert_eq!(report.tools.len(), 1);
        assert_eq!(report.tools["edit"].results, 1);
    }

    #[test]
    fn selects_newest_candidate_even_within_the_same_second() {
        let (home, group, body) = fixture();
        for i in 0..MAX_FILES {
            write(&group.join(format!("z{i}.jsonl")), &body, NOW - 1);
        }
        let newest = group.join("a.jsonl");
        write(&newest, &(body + &result("bash", true)), NOW - 1);
        File::options()
            .write(true)
            .open(newest)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::new((NOW - 1) as u64, 500_000_000))
            .unwrap();
        let report = scan(&home, NOW).unwrap();
        fs::remove_dir_all(home).unwrap();
        assert_eq!(report.tools["bash"].results, 1);
        assert_eq!(report.tools["edit"].results, MAX_FILES);
    }

    #[test]
    fn selects_recent_files_with_caps_on_size_and_count() {
        let (home, group, body) = fixture();
        let large = group.join("large.jsonl");
        File::create(&large).unwrap().set_len(MAX_FILE + 1).unwrap();
        File::options()
            .write(true)
            .open(&large)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(NOW as u64))
            .unwrap();
        write(&group.join("old.jsonl"), &body, NOW - DAYS * 86_400 - 1);
        for i in 0..MAX_FILES {
            write(&group.join(format!("{i}.jsonl")), &body, NOW - 1);
        }
        let report = scan(&home, NOW).unwrap();
        assert_eq!(report.sessions, MAX_FILES - 1);
        assert_eq!(report.skipped_files, 2);
        assert_eq!(report.tools["edit"].sessions_with_errors, MAX_FILES - 1);
        fs::remove_dir_all(home).unwrap();
    }
}

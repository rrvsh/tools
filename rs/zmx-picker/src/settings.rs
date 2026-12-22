use axum::http::StatusCode;
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString},
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{mpsc, oneshot, watch};

const MAX_BYTES: u64 = 64 * 1024;
const NAME: &CStr = c"settings.json";
const UNAVAILABLE: (StatusCode, &str) = (StatusCode::SERVICE_UNAVAILABLE, "Settings unavailable");
const WRITE_ERROR: (StatusCode, &str) =
    (StatusCode::INTERNAL_SERVER_ERROR, "Cannot write settings");
type SaveResult = Result<Value, (StatusCode, &'static str)>;
type Save = (Value, oneshot::Sender<SaveResult>);

#[derive(Clone)]
pub struct Store {
    snapshots: watch::Receiver<Value>,
    saves: mpsc::Sender<Save>,
}

impl Store {
    pub fn start(schema: Value) -> Self {
        Self::at(
            schema,
            std::env::home_dir().expect("home directory"),
            std::env::var_os("ZMX_WEB_DEFAULTS").map(PathBuf::from),
        )
    }

    fn at(schema: Value, home: PathBuf, defaults: Option<PathBuf>) -> Self {
        let builtin: Value = schema
            .as_object()
            .unwrap()
            .iter()
            .map(|(key, rule)| (key.clone(), rule["default"].clone()))
            .collect();
        let (updates, snapshots) = watch::channel(json!({
            "revision":"", "defaults":builtin, "overrides":{}, "effective":builtin,
            "error":"Loading settings"
        }));
        let mut worker = Worker {
            schema,
            builtin,
            home,
            defaults,
            updates,
            previous: None,
            // Do not reuse a client's old revision when the daemon restarts.
            revision: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        };
        let (saves, mut requests) = mpsc::channel::<Save>(8);
        tokio::spawn(async move {
            // One owner serializes polling and writes, even if the HTTP caller disconnects.
            let mut save: Option<Save> = None;
            loop {
                let Ok(next) = tokio::task::spawn_blocking(move || {
                    worker.refresh();
                    if let Some((request, reply)) = save {
                        let _ = reply.send(worker.save(request));
                    }
                    worker
                })
                .await
                else {
                    break;
                };
                worker = next;
                save = tokio::select! {
                    request = requests.recv() => match request {
                        Some(request) => Some(request),
                        None => break,
                    },
                    _ = tokio::time::sleep(Duration::from_secs(1)) => None,
                };
            }
        });
        Self { snapshots, saves }
    }

    pub fn subscribe(&self) -> watch::Receiver<Value> {
        let mut receiver = self.snapshots.clone();
        receiver.mark_unchanged();
        receiver
    }

    pub async fn save(&self, request: Value) -> SaveResult {
        let (reply, result) = oneshot::channel();
        self.saves
            .send((request, reply))
            .await
            .map_err(|_| UNAVAILABLE)?;
        result.await.map_err(|_| UNAVAILABLE)?
    }
}

#[derive(PartialEq)]
struct Files {
    defaults: Result<Vec<u8>, io::ErrorKind>,
    overrides: Result<Option<Vec<u8>>, io::ErrorKind>,
}

struct Worker {
    schema: Value,
    builtin: Value,
    home: PathBuf,
    defaults: Option<PathBuf>,
    previous: Option<Files>,
    revision: u128,
    updates: watch::Sender<Value>,
}

fn valid(schema: &Value, settings: &Value) -> bool {
    settings.as_object().is_some_and(|values| {
        values.iter().all(|(key, value)| {
            let rule = &schema[key];
            match &rule["default"] {
                Value::Bool(_) => value.is_boolean(),
                Value::String(_) => rule["options"]
                    .as_array()
                    .is_some_and(|options| options.contains(value)),
                Value::Number(_) => value.as_i64().is_some_and(|n| {
                    rule["min"].as_i64().is_some_and(|min| n >= min)
                        && rule["max"].as_i64().is_some_and(|max| n <= max)
                }),
                _ => false,
            }
        })
    })
}

fn merge(mut base: Value, changes: &Value) -> Value {
    base.as_object_mut()
        .unwrap()
        .extend(changes.as_object().unwrap().clone());
    base
}

impl Worker {
    fn parse(&self, bytes: &[u8]) -> Option<Value> {
        serde_json::from_slice(bytes)
            .ok()
            .filter(|value| valid(&self.schema, value))
    }

    fn refresh(&mut self) {
        // Compare bytes, not timestamps: editors may replace a file within one clock tick.
        let files = Files {
            defaults: match &self.defaults {
                Some(path) => OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(path)
                    .and_then(|file| read(file, false))
                    .map_err(|error| error.kind()),
                None => Ok(b"{}".to_vec()),
            },
            overrides: read_overrides(&self.home).map_err(|error| error.kind()),
        };
        if self.previous.as_ref() == Some(&files) {
            return;
        }
        let mut next = self.updates.borrow().clone();
        let loaded = (|| {
            let bytes = files
                .defaults
                .as_deref()
                .map_err(|_| "Cannot read settings defaults")?;
            let defaults = self.parse(bytes).ok_or("Invalid settings defaults")?;
            let defaults = merge(self.builtin.clone(), &defaults);
            // At startup a bad user file must not discard valid host policy.
            if next["revision"] == "" {
                next["defaults"] = defaults.clone();
                next["effective"] = defaults.clone();
            }
            let overrides = match files
                .overrides
                .as_ref()
                .map_err(|_| "Cannot read settings overrides")?
            {
                Some(bytes) => self.parse(bytes).ok_or("Invalid settings overrides")?,
                None => json!({}),
            };
            next["effective"] = merge(defaults.clone(), &overrides);
            next["defaults"] = defaults;
            next["overrides"] = overrides;
            Ok::<_, &'static str>(())
        })();
        next["error"] = json!(loaded.err());
        self.previous = Some(files);
        self.revision += 1;
        next["revision"] = self.revision.to_string().into();
        self.updates.send_replace(next);
    }

    fn check_revision(&self, request: &Value) -> Result<(), (StatusCode, &'static str)> {
        let current = self.updates.borrow();
        if !current["error"].is_null() {
            return Err(UNAVAILABLE);
        }
        if request["revision"] != current["revision"] {
            return Err((StatusCode::CONFLICT, "Settings changed on disk"));
        }
        Ok(())
    }

    fn save(&mut self, request: Value) -> SaveResult {
        let overrides = &request["overrides"];
        if request.as_object().is_none_or(|object| object.len() != 2)
            || !request["revision"].is_string()
            || !valid(&self.schema, overrides)
        {
            return Err((StatusCode::BAD_REQUEST, "Invalid settings request"));
        }
        self.check_revision(&request)?;
        let dir = directory(&self.home, true).map_err(|_| WRITE_ERROR)?;
        let temp = CString::new(format!(
            ".settings-{}-{}.tmp",
            std::process::id(),
            self.revision
        ))
        .unwrap();
        let mut file = open_at(&dir, &temp, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)
            .map_err(|_| WRITE_ERROR)?;
        let fd = dir.as_raw_fd();
        let result = (|| {
            let mut bytes = serde_json::to_vec_pretty(overrides).map_err(|_| WRITE_ERROR)?;
            bytes.push(b'\n');
            if bytes.len() as u64 > MAX_BYTES {
                return Err((StatusCode::BAD_REQUEST, "Settings too large"));
            }
            file.write_all(&bytes)
                .and_then(|()| file.sync_all())
                .map_err(|_| WRITE_ERROR)?;
            // External editors do not participate in our save queue. Recheck after sync.
            self.refresh();
            self.check_revision(&request)?;
            // SAFETY: both names are live C strings relative to the pinned directory.
            if unsafe { libc::renameat(fd, temp.as_ptr(), fd, NAME.as_ptr()) } != 0 {
                return Err(WRITE_ERROR);
            }
            Ok(())
        })();
        if result.is_err() {
            // SAFETY: unlink only the temporary entry we created in this directory.
            unsafe { libc::unlinkat(fd, temp.as_ptr(), 0) };
        }
        result?;
        self.previous = None;
        self.refresh();
        let current = self.updates.borrow();
        if !current["error"].is_null() || current["overrides"] != *overrides {
            return Err(WRITE_ERROR);
        }
        Ok(current.clone())
    }
}

// Pin each mutable path component; a swapped directory must not redirect a save.
pub(crate) fn open_at(dir: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
    // SAFETY: dir and name outlive openat. A successful descriptor transfers once to File.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOFOLLOW,
            0o600 as libc::c_int,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn check_owner(info: &std::fs::Metadata) -> io::Result<()> {
    // SAFETY: geteuid takes no arguments and has no preconditions.
    if info.uid() != unsafe { libc::geteuid() } || info.mode() & 0o022 != 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(())
}

pub(crate) fn directory(home: &Path, create: bool) -> io::Result<File> {
    let mut dir = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(home)?;
    for name in [c".config", c"pi-web"] {
        if create {
            // SAFETY: dir and the constant name remain valid for the call.
            if unsafe { libc::mkdirat(dir.as_raw_fd(), name.as_ptr(), 0o700) } != 0 {
                let error = io::Error::last_os_error();
                if error.kind() != io::ErrorKind::AlreadyExists {
                    return Err(error);
                }
            }
        }
        dir = open_at(&dir, name, libc::O_RDONLY | libc::O_DIRECTORY)?;
        check_owner(&dir.metadata()?)?;
    }
    Ok(dir)
}

fn read_overrides(home: &Path) -> io::Result<Option<Vec<u8>>> {
    match directory(home, false).and_then(|dir| open_at(&dir, NAME, libc::O_RDONLY)) {
        Ok(file) => read(file, true).map(Some),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn read(file: File, mutable: bool) -> io::Result<Vec<u8>> {
    let info = file.metadata()?;
    if mutable {
        check_owner(&info)?;
    }
    if !info.is_file() || (mutable && info.nlink() != 1) || info.len() > MAX_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};
    use tokio::time::timeout;

    fn schema() -> Value {
        json!({
            "accent":{"default":"gold", "options":["gold","aqua"]},
            "blink":{"default":true},
            "tabSize":{"default":4,"min":1,"max":8}
        })
    }

    struct Home(PathBuf);

    impl Home {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("picker-settings-{}-{name}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn settings(&self) -> PathBuf {
            self.0.join(".config/pi-web/settings.json")
        }

        async fn start(&self, defaults: Option<PathBuf>) -> (Store, Value) {
            let store = Store::at(schema(), self.0.clone(), defaults);
            let mut rx = store.subscribe();
            let value = timeout(Duration::from_secs(3), rx.wait_for(|v| v["revision"] != ""))
                .await
                .unwrap()
                .unwrap()
                .clone();
            (store, value)
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn validation_requires_schema_keys_types_options_and_integer_bounds() {
        for invalid in [
            json!([]),
            json!({"bogus":true}),
            json!({"blink":1}),
            json!({"accent":"red"}),
            json!({"accent":null}),
            json!({"tabSize":"2"}),
            json!({"tabSize":2.0}),
            json!({"tabSize":0}),
            json!({"tabSize":9}),
        ] {
            assert!(!valid(&schema(), &invalid), "{invalid}");
        }
        assert!(valid(
            &schema(),
            &json!({"tabSize":1,"accent":"aqua","blink":false})
        ));
        assert!(valid(&schema(), &json!({"tabSize":8})));
    }

    #[tokio::test]
    async fn concurrent_saves_replace_overrides_atomically_and_reject_stale_revisions() {
        let home = Home::new("save");
        let (store, first) = home.start(None).await;
        assert!(first["error"].is_null());
        let request = json!({"revision":first["revision"], "overrides":{"blink":false}});
        for invalid in [
            json!({"overrides":{}}),
            json!({"revision":1,"overrides":{}}),
            json!({"revision":first["revision"],"overrides":{},"extra":true}),
            json!({"revision":first["revision"],"overrides":{"blink":"false"}}),
        ] {
            assert_eq!(
                store.save(invalid).await.unwrap_err().0,
                StatusCode::BAD_REQUEST
            );
        }
        assert!(!home.settings().exists());
        let mut rx = store.subscribe();
        let (a, b) = tokio::join!(store.save(request.clone()), store.save(request));
        let saved = match (a, b) {
            (Ok(saved), Err((StatusCode::CONFLICT, _)))
            | (Err((StatusCode::CONFLICT, _)), Ok(saved)) => saved,
            other => panic!("unexpected results: {other:?}"),
        };
        assert!(rx.has_changed().unwrap());
        assert_eq!(*rx.borrow_and_update(), saved);
        assert_eq!(saved["effective"]["blink"], false);
        let original = File::open(home.settings()).unwrap();
        assert_eq!(original.metadata().unwrap().mode() & 0o777, 0o600);
        let next = store
            .save(json!({"revision":saved["revision"],"overrides":{"tabSize":2}}))
            .await
            .unwrap();
        assert_eq!(next["effective"]["blink"], true);
        assert_eq!(
            serde_json::from_reader::<_, Value>(original).unwrap(),
            json!({"blink":false})
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(home.settings()).unwrap()).unwrap(),
            json!({"tabSize":2})
        );
        drop(store);
        rx.borrow_and_update();
        assert!(
            timeout(Duration::from_secs(2), rx.changed())
                .await
                .unwrap()
                .is_err()
        );
    }

    #[tokio::test]
    async fn external_edits_conflict_before_poll_and_invalid_files_retain_last_good() {
        let home = Home::new("edit");
        let defaults = home.0.join("defaults.json");
        fs::write(&defaults, r#"{"accent":"aqua"}"#).unwrap();
        let (store, first) = home.start(Some(defaults.clone())).await;
        assert_eq!(first["defaults"]["accent"], "aqua");
        fs::create_dir_all(home.settings().parent().unwrap()).unwrap();
        fs::write(home.settings(), r#"{"blink":false}"#).unwrap();
        let conflict = store
            .save(json!({"revision":first["revision"],"overrides":{}}))
            .await
            .unwrap_err();
        assert_eq!(conflict.0, StatusCode::CONFLICT);
        let mut rx = store.subscribe();
        let good = rx.borrow().clone();
        assert_eq!(good["effective"]["blink"], false);
        fs::write(home.settings(), "{").unwrap();
        timeout(Duration::from_secs(3), rx.changed())
            .await
            .unwrap()
            .unwrap();
        let invalid = rx.borrow_and_update().clone();
        assert!(invalid["error"].is_string());
        assert_eq!(invalid["effective"], good["effective"]);
        assert_eq!(
            store
                .save(json!({"revision":invalid["revision"],"overrides":{}}))
                .await,
            Err(UNAVAILABLE)
        );
        assert_eq!(fs::read_to_string(home.settings()).unwrap(), "{");
        fs::remove_file(home.settings()).unwrap();
        timeout(Duration::from_secs(3), rx.changed())
            .await
            .unwrap()
            .unwrap();
        let restored = rx.borrow_and_update().clone();
        assert!(restored["error"].is_null());
        assert_eq!(restored["effective"], first["defaults"]);
        fs::remove_file(defaults).unwrap();
        assert_eq!(
            store
                .save(json!({"revision":restored["revision"],"overrides":{}}))
                .await,
            Err(UNAVAILABLE)
        );
        assert_eq!(rx.borrow()["defaults"], first["defaults"]);
        assert!(!home.settings().exists());
    }

    #[tokio::test]
    async fn invalid_startup_uses_valid_defaults_and_never_overwrites_bad_data() {
        let home = Home::new("startup");
        let defaults = home.0.join("defaults.json");
        fs::write(&defaults, r#"{"blink":false}"#).unwrap();
        fs::create_dir_all(home.settings().parent().unwrap()).unwrap();
        fs::write(home.settings(), r#"{"tabSize":99}"#).unwrap();
        let (store, first) = home.start(Some(defaults)).await;
        assert_eq!(
            first["effective"],
            json!({"accent":"gold","blink":false,"tabSize":4})
        );
        assert!(first["error"].is_string());
        assert_eq!(
            store
                .save(json!({"revision":first["revision"],"overrides":{}}))
                .await,
            Err(UNAVAILABLE)
        );
        assert_eq!(
            fs::read_to_string(home.settings()).unwrap(),
            r#"{"tabSize":99}"#
        );
    }

    #[test]
    fn overrides_reject_shared_write_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let home = Home::new("permissions");
        let path = home.settings();
        let parent = path.parent().unwrap();
        std::fs::create_dir_all(parent).unwrap();
        std::fs::write(&path, "{}").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(read_overrides(&home.0).is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert!(read_overrides(&home.0).is_ok());
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o770)).unwrap();
        assert!(read_overrides(&home.0).is_err());
    }

    #[test]
    fn overrides_refuse_links_nonregular_and_large_files() {
        let home = Home::new("links");
        let file = home.settings();
        let dir = file.parent().unwrap();
        fs::create_dir_all(dir).unwrap();
        let other = home.0.join("other");
        fs::write(&other, "{}").unwrap();
        symlink(&other, &file).unwrap();
        assert!(read_overrides(&home.0).is_err());
        fs::remove_file(&file).unwrap();
        fs::hard_link(&other, &file).unwrap();
        assert!(read_overrides(&home.0).is_err());
        fs::remove_file(&file).unwrap();
        File::create(&file).unwrap().set_len(MAX_BYTES + 1).unwrap();
        assert!(read_overrides(&home.0).is_err());
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(read_overrides(&home.0).is_err());
        fs::remove_dir_all(dir).unwrap();
        symlink(&home.0, dir).unwrap();
        assert!(read_overrides(&home.0).is_err());
        assert!(directory(&home.0, true).is_err());
    }
}

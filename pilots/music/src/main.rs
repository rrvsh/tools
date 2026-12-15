mod player;

use anyhow::{Context, Result, bail, ensure};
use player::Player;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, MetadataExt},
        net::{UnixListener, UnixStream},
    },
    path::PathBuf,
    time::Duration,
};

#[derive(Default)]
struct Deck {
    queue: Vec<String>,
    current: Option<usize>,
    player: Option<Player>,
    paused: bool,
    volume: u8,
    error: Option<String>,
}

impl Deck {
    fn start(&mut self, engine: &str, index: usize) -> Result<()> {
        let path = self.queue.get(index).context("end of queue")?;
        self.player = Some(Player::load(engine, path, self.volume)?);
        self.current = Some(index);
        self.paused = false;
        self.error = None;
        Ok(())
    }

    fn tick(&mut self, engine: &str) {
        let Some(player) = &self.player else { return };
        match player.finished() {
            Ok(false) => return,
            Ok(true) => {
                let next = self.current.unwrap() + 1;
                if next < self.queue.len() {
                    match self.start(engine, next) {
                        Ok(()) => return,
                        Err(e) => self.error = Some(e.to_string()),
                    }
                }
            }
            Err(e) => self.error = Some(e.to_string()),
        }
        self.player = None;
        self.current = None;
    }

    fn run(&mut self, engine: &str, args: &[String]) -> Result<()> {
        let active = self.player.as_ref();
        match args.first().map(String::as_str).unwrap_or("") {
            "play-now" | "add" => {
                let path = args.get(1).context("expected path")?;
                ensure!(std::path::Path::new(path).is_file(), "not a local file");
                if args[0] == "add" {
                    self.queue.push(path.clone());
                } else if let Some(i) = self.current.filter(|&i| self.queue[i] == *path) {
                    self.start(engine, i)?;
                } else {
                    let index = self.current.map_or(self.queue.len(), |i| i + 1);
                    self.queue.insert(index, path.clone());
                    if let Err(e) = self.start(engine, index) {
                        self.queue.remove(index);
                        return Err(e);
                    }
                }
            }
            "next" => self.start(engine, self.current.map_or(0, |i| i + 1))?,
            "prev" => self.start(engine, self.current.unwrap_or(0).saturating_sub(1))?,
            "toggle" if active.is_none() => self.start(engine, 0)?,
            "toggle" => {
                active.unwrap().pause(!self.paused)?;
                self.paused = !self.paused;
            }
            "stop" => {
                self.current = None;
                self.player = None;
            }
            "volume" => {
                let arg = args.get(1).context("expected percent")?;
                let base = if arg.starts_with(['+', '-']) {
                    i32::from(self.volume)
                } else {
                    0
                };
                let value = base.saturating_add(arg.parse()?).clamp(0, 100) as u8;
                if let Some(p) = active {
                    p.volume(value)?;
                }
                self.volume = value;
            }
            "seek" => {
                let p = active.context("nothing playing")?;
                let arg = args.get(1).context("expected seconds")?;
                let base = if arg.starts_with(['+', '-']) {
                    p.position()
                } else {
                    0.
                };
                p.seek((base + arg.parse::<f64>()?).max(0.))?;
            }
            "status" | "queue" => (),
            _ => bail!(
                "expected play-now/add PATH, toggle, stop, next, prev, volume PERCENT, seek SECONDS, queue or status"
            ),
        }
        Ok(())
    }

    fn status(&self) -> Value {
        json!({
            "file": self.current.map(|i| &self.queue[i]),
            "state": if self.player.is_none() {"stop"} else if self.paused {"pause"} else {"play"},
            "volume": self.volume, "position": self.player.as_ref().map(Player::position),
            "index": self.current, "length": self.queue.len(), "error": self.error,
        })
    }
}

fn main() -> Result<()> {
    let mut args: Vec<_> = env::args().skip(1).collect();
    let dir = match env::var_os("MUSIC_RUNTIME") {
        Some(path) => PathBuf::from(path),
        None => {
            PathBuf::from(env::var_os("HOME").context("no HOME")?).join(".local/state/music-pilot")
        }
    };
    let socket = dir.join("control");
    if args.first().is_some_and(|s| s == "daemon") {
        let engine = args.get(1).context("daemon gst|mpv")?;
        match engine.as_str() {
            "gst" => gst::init()?,
            "mpv" => (),
            _ => bail!("daemon gst|mpv"),
        }
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)?;
        let meta = dir.symlink_metadata()?;
        ensure!(
            meta.is_dir() && meta.mode() & 0o077 == 0,
            "need a private runtime directory"
        );
        let lock = fs::File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("lock"))?;
        lock.try_lock().context("another daemon is running")?;
        if let Ok(metadata) = socket.symlink_metadata() {
            use std::os::unix::fs::FileTypeExt;
            ensure!(
                metadata.file_type().is_socket(),
                "control path is not a socket"
            );
            fs::remove_file(&socket)?;
        }
        let listener = UnixListener::bind(socket)?;
        let mut decks = [60, 0].map(|volume| Deck {
            volume,
            ..Default::default()
        });
        loop {
            for deck in &mut decks {
                deck.tick(engine);
            }
            // Sleep in accept when neither deck needs end-of-track handling.
            listener.set_nonblocking(
                decks
                    .iter()
                    .any(|deck| deck.player.is_some() && !deck.paused),
            )?;
            let mut stream = match listener.accept() {
                Ok((s, _)) => s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                }
                Err(e) => return Err(e.into()),
            };
            stream.set_read_timeout(Some(Duration::from_millis(300)))?;
            stream.set_write_timeout(Some(Duration::from_millis(300)))?;
            let result = (|| -> Result<Value> {
                let mut line = String::new();
                BufReader::new((&stream).take(65536)).read_line(&mut line)?;
                let mut args: Vec<String> = serde_json::from_str(&line)?;
                let index = match args.first().map(String::as_str) {
                    Some("a") => {
                        args.remove(0);
                        0
                    }
                    Some("b") => {
                        args.remove(0);
                        1
                    }
                    _ => 0,
                };
                decks[index].run(engine, &args)?;
                if args[0] == "queue" {
                    return Ok(json!({"queue": decks[index].queue}));
                }
                Ok(json!({"engine": engine, "a": decks[0].status(), "b": decks[1].status()}))
            })();
            let reply = result.unwrap_or_else(|e| json!({"error": e.to_string()}));
            let _ = writeln!(stream, "{reply}");
        }
    }
    if let [.., cmd, path] = &mut args[..]
        && matches!(cmd.as_str(), "add" | "play-now")
    {
        // Absolute, but keep the user's symlink rather than resolving it.
        *path = std::path::absolute(&*path)?
            .into_os_string()
            .into_string()
            .map_err(|_| anyhow::anyhow!("invalid path"))?;
    }
    let mut stream =
        UnixStream::connect(socket).context("start music daemon gst or music daemon mpv")?;
    stream.set_read_timeout(Some(Duration::from_secs(7)))?;
    writeln!(stream, "{}", json!(args))?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line)?;
    let reply: Value = serde_json::from_str(&line)?;
    if let Some(e) = reply["error"].as_str() {
        bail!("{e}")
    }
    print!("{line}");
    Ok(())
}

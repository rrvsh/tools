use anyhow::{Context, Result, bail, ensure};
use gst::{State, prelude::*};
use std::{
    env, fs,
    io::{Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::DirBuilderExt,
        net::{UnixListener, UnixStream},
    },
    path::Path,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

enum Event {
    Command(Vec<u8>, UnixStream),
    Ready(u64),
    End(u64, Option<String>),
}

struct Track {
    id: u64,
    pipeline: gst::Element,
    paused: bool,
}

impl Drop for Track {
    fn drop(&mut self) {
        let _ = self.pipeline.set_state(State::Null);
    }
}

struct Pending {
    track: Track,
    client: UnixStream,
    deadline: Instant,
}

fn reply(mut client: UnixStream, result: Result<()>) {
    // A superseded selection isn't a playback error.
    match result {
        Ok(()) => {
            let _ = client.write_all(b"ok");
        }
        Err(e) => {
            let _ = write!(client, "{e:#}");
        }
    }
}

fn main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let command = args
        .next()
        .context("expected daemon, play PATH, toggle, pause or stop")?;
    // launchd and terminal shells may have different temporary directories.
    let dir = if cfg!(target_os = "macos") {
        std::path::PathBuf::from(env::var_os("HOME").context("missing HOME")?)
            .join(".local/state/music")
    } else {
        std::path::PathBuf::from(env::var_os("XDG_RUNTIME_DIR").context("missing XDG_RUNTIME_DIR")?)
            .join("music")
    };
    let socket = dir.join("control");
    if command != "daemon" {
        let mut request = command.as_bytes().to_vec();
        if command == "play" {
            let path = std::path::absolute(args.next().context("missing file")?)?;
            request.push(0);
            request.extend(path.as_os_str().as_bytes());
        }
        ensure!(args.next().is_none(), "unexpected argument");
        let mut stream = UnixStream::connect(socket).context("music daemon unavailable")?;
        stream.set_read_timeout(Some(Duration::from_secs(7)))?;
        stream.set_write_timeout(Some(Duration::from_secs(1)))?;
        stream.write_all(&request)?;
        stream.shutdown(std::net::Shutdown::Write)?;
        let mut response = String::new();
        stream.read_to_string(&mut response)?;
        ensure!(!response.is_empty(), "daemon disconnected");
        ensure!(response == "ok", "{response}");
        return Ok(());
    }

    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)?;
    let lock = fs::File::options()
        .create(true)
        .append(true)
        .open(dir.join("lock"))?;
    lock.try_lock().context("music daemon already running")?;
    gst::init()?;
    if let Ok(meta) = socket.symlink_metadata() {
        use std::os::unix::fs::FileTypeExt;
        ensure!(meta.file_type().is_socket(), "control path is not a socket");
        fs::remove_file(&socket)?;
    }
    let listener = UnixListener::bind(socket)?;
    let (tx, rx) = mpsc::channel();
    let events = tx.clone();
    thread::spawn(move || {
        for client in listener.incoming() {
            let Ok(mut client) = client else { continue };
            let events = events.clone();
            // A client that hasn't finished writing must not stall the media keys.
            thread::spawn(move || -> Result<()> {
                client.set_read_timeout(Some(Duration::from_millis(300)))?;
                client.set_write_timeout(Some(Duration::from_millis(300)))?;
                let mut bytes = Vec::new();
                (&mut client).take(8192).read_to_end(&mut bytes)?;
                ensure!(bytes.len() < 8192, "request too long");
                let _ = events.send(Event::Command(bytes, client));
                Ok(())
            });
        }
    });
    let mut current: Option<Track> = None;
    let mut pending: Option<Pending> = None;
    let mut id = 0;
    loop {
        let event = if let Some(load) = &pending {
            let remaining = load.deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                Event::End(load.track.id, Some("audio preroll timed out".into()))
            } else {
                match rx.recv_timeout(remaining) {
                    Ok(event) => event,
                    Err(_) => continue,
                }
            }
        } else {
            rx.recv()?
        };
        match event {
            Event::Command(bytes, client) => {
                if (bytes == b"stop" || bytes.starts_with(b"play\0"))
                    && let Some(old) = pending.take()
                {
                    reply(old.client, Ok(()));
                }
                if let Some(raw) = bytes.strip_prefix(b"play\0") {
                    id += 1;
                    let path = Path::new(std::ffi::OsStr::from_bytes(raw));
                    match Track::prepare(id, path, tx.clone()) {
                        Ok(track) => {
                            pending = Some(Pending {
                                track,
                                client,
                                deadline: Instant::now() + Duration::from_secs(4),
                            })
                        }
                        Err(err) => reply(client, Err(err)),
                    }
                    continue;
                }
                let result = (|| -> Result<()> {
                    match bytes.as_slice() {
                        b"stop" => current = None,
                        b"pause" | b"toggle" => {
                            let pause = bytes == b"pause"
                                || !current
                                    .as_ref()
                                    .or_else(|| pending.as_ref().map(|p| &p.track))
                                    .is_some_and(|p| p.paused);
                            if let Some(load) = pending.as_mut() {
                                load.track.paused = pause;
                            }
                            if let Some(track) = current.as_mut() {
                                track.pipeline.set_state(if pause {
                                    State::Paused
                                } else {
                                    State::Playing
                                })?;
                                track.paused = pause;
                            }
                        }
                        _ => bail!("unknown command"),
                    }
                    Ok(())
                })();
                reply(client, result);
            }
            Event::Ready(n) => {
                // Ignore late messages from a cancelled or already playing pipeline.
                if let Some(load) = pending.take_if(|p| p.track.id == n) {
                    let result = (|| -> Result<()> {
                        if let Some(old) = &current {
                            old.pipeline.set_state(State::Paused)?;
                        }
                        if !load.track.paused
                            && let Err(err) = load.track.pipeline.set_state(State::Playing)
                        {
                            if let Some(old) = &current
                                && !old.paused
                            {
                                old.pipeline.set_state(State::Playing)?;
                            }
                            return Err(err.into());
                        }
                        current = Some(load.track);
                        Ok(())
                    })();
                    reply(load.client, result);
                }
            }
            Event::End(n, error) => {
                if let Some(load) = pending.take_if(|p| p.track.id == n) {
                    reply(
                        load.client,
                        Err(anyhow::Error::msg(
                            error.unwrap_or_else(|| "no audio".into()),
                        )),
                    );
                } else if current.take_if(|p| p.id == n).is_some()
                    && let Some(e) = error
                {
                    eprintln!("playback failed: {e}");
                }
            }
        }
    }
}

impl Track {
    fn prepare(id: u64, path: &Path, events: mpsc::Sender<Event>) -> Result<Self> {
        ensure!(
            path.is_absolute() && path.is_file(),
            "expected a local file"
        );
        let uri = gst::glib::filename_to_uri(path, None)?;
        let sink = gst::ElementFactory::make(if cfg!(target_os = "macos") {
            "osxaudiosink"
        } else {
            "pipewiresink"
        })
        .build()?;
        let gain = gst::parse::bin_from_description(
            "audioconvert ! rgvolume album-mode=false fallback-gain=0 ! rglimiter ! audioconvert",
            true,
        )?;
        let pipeline = gst::ElementFactory::make("playbin3")
            .property("uri", uri.as_str())
            .property_from_str("flags", "audio")
            .property("audio-sink", sink)
            .property("audio-filter", gain)
            .build()?;
        // Forward events instead of blocking the command loop waiting for preroll.
        let ready = events.clone();
        pipeline.bus().unwrap().set_sync_handler(move |_, message| {
            let event = match message.view() {
                gst::MessageView::AsyncDone(_) => Event::Ready(id),
                gst::MessageView::Eos(_) => Event::End(id, None),
                gst::MessageView::Error(e) => Event::End(id, Some(e.error().to_string())),
                _ => return gst::BusSyncReply::Drop,
            };
            let _ = events.send(event);
            gst::BusSyncReply::Drop
        });
        let track = Self {
            id,
            pipeline,
            paused: false,
        };
        if track.pipeline.set_state(State::Paused)? == gst::StateChangeSuccess::Success {
            // A synchronous state change doesn't emit ASYNC_DONE.
            let _ = ready.send(Event::Ready(id));
        }
        Ok(track)
    }
}

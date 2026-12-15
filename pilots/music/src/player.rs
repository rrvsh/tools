use anyhow::{Result, bail, ensure};
use gst::{ClockTime, State, prelude::*};
use libmpv2::{Mpv, events::Event, mpv_end_file_reason};
use std::time::{Duration, Instant};

pub enum Player {
    Gst(gst::Element),
    Mpv(Mpv),
}

impl Drop for Player {
    fn drop(&mut self) {
        if let Self::Gst(p) = self {
            let _ = p.set_state(State::Null);
        }
    }
}

impl Player {
    // Preroll a fresh player before replacing the active one. A rejected track
    // leaves playback intact and old end-of-stream events cannot skip a song.
    pub fn load(engine: &str, path: &str, volume: u8) -> Result<Self> {
        let player = match engine {
            "gst" => {
                let uri = gst::glib::filename_to_uri(path, None)?;
                let sink = gst::ElementFactory::make(if cfg!(target_os = "macos") {
                    "osxaudiosink"
                } else if std::env::var_os("PULSE_SERVER").is_some() {
                    "pulsesink"
                } else {
                    "pipewiresink"
                })
                .build()?;
                let gain = gst::parse::bin_from_description(
                    "audioconvert ! rgvolume album-mode=false ! rglimiter ! audioconvert",
                    true,
                )?;
                let p = gst::ElementFactory::make("playbin3")
                    .property("uri", uri.as_str())
                    .property_from_str("flags", "audio+soft-volume")
                    .property("audio-sink", sink)
                    .property("audio-filter", gain)
                    .build()?;
                let player = Self::Gst(p.clone());
                p.set_state(State::Paused)?;
                let (result, state, _) = p.state(ClockTime::from_seconds(4));
                result?;
                ensure!(state == State::Paused, "audio preroll timed out");
                player
            }
            "mpv" => {
                let p = Mpv::with_initializer(|init| {
                    for (key, value) in [
                        ("config", "no"),
                        ("video", "no"),
                        ("pause", "yes"),
                        ("audio-display", "no"),
                        ("replaygain", "track"),
                        ("load-scripts", "no"),
                        ("ytdl", "no"),
                        ("sub-auto", "no"),
                        ("audio-file-auto", "no"),
                        ("access-references", "no"),
                    ] {
                        init.set_option(key, value)?;
                    }
                    if std::env::var_os("PULSE_SERVER").is_some() {
                        init.set_option("ao", "pulse")?;
                    }
                    Ok(())
                })?;
                p.command("loadfile", &[path])?;
                let start = Instant::now();
                loop {
                    ensure!(
                        start.elapsed() < Duration::from_secs(4),
                        "audio load timed out"
                    );
                    if let Some(event) = p.wait_event(0.1) {
                        match event? {
                            Event::FileLoaded => break,
                            Event::EndFile(_) => bail!("could not load audio"),
                            _ => (),
                        }
                    }
                }
                ensure!(p.get_property::<i64>("aid").is_ok(), "no audio stream");
                Self::Mpv(p)
            }
            _ => bail!("expected gst or mpv"),
        };
        player.volume(volume)?;
        player.pause(false)?;
        Ok(player)
    }

    pub fn volume(&self, percent: u8) -> Result<()> {
        let gain = f64::from(percent) / 100.;
        match self {
            Self::Gst(p) => p.set_property("volume", gain),
            // mpv uses a cubic volume curve; use linear gain on both engines.
            Self::Mpv(p) => p.set_property("volume", gain.cbrt() * 100.)?,
        }
        Ok(())
    }

    pub fn pause(&self, paused: bool) -> Result<()> {
        match self {
            Self::Gst(p) => {
                p.set_state(if paused {
                    State::Paused
                } else {
                    State::Playing
                })?;
            }
            Self::Mpv(p) => p.set_property("pause", paused)?,
        }
        Ok(())
    }

    pub fn position(&self) -> f64 {
        match self {
            Self::Gst(p) => p
                .query_position::<ClockTime>()
                .map_or(0., |t| t.seconds_f64()),
            Self::Mpv(p) => p.get_property("time-pos").unwrap_or(0.),
        }
    }

    pub fn seek(&self, seconds: f64) -> Result<()> {
        ensure!((0.0..1e8).contains(&seconds), "invalid position");
        match self {
            Self::Gst(p) => p.seek_simple(
                gst::SeekFlags::FLUSH | gst::SeekFlags::ACCURATE,
                ClockTime::from_seconds_f64(seconds),
            )?,
            Self::Mpv(p) => p.command("seek", &[&seconds.to_string(), "absolute+exact"])?,
        }
        Ok(())
    }

    pub fn finished(&self) -> Result<bool> {
        match self {
            Self::Gst(p) => {
                for msg in p.bus().unwrap().iter() {
                    match msg.view() {
                        gst::MessageView::Eos(_) => return Ok(true),
                        gst::MessageView::Error(e) => bail!("{}", e.error()),
                        _ => (),
                    }
                }
            }
            Self::Mpv(p) => {
                while let Some(event) = p.wait_event(0.) {
                    match event? {
                        Event::EndFile(mpv_end_file_reason::Eof) => return Ok(true),
                        Event::EndFile(_) | Event::Shutdown => bail!("mpv stopped unexpectedly"),
                        _ => (),
                    }
                }
            }
        }
        Ok(false)
    }
}

mod backend;
mod model;
mod ui;

use std::{
    fs,
    io::{self, stdout},
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use backend::{Backend, SessionKey};
use crossterm::{
    event::{self, Event, KeyCode, KeyEvent, KeyModifiers},
    execute,
    terminal::{EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode},
};
use model::{App, Mode, Outcome, PreviewMessage};
use ratatui::{Terminal, backend::CrosstermBackend};

fn main() -> Result<()> {
    let backend = Backend::discover()?;
    let options = Options::parse(&backend);
    let mut anchor = options.anchor.clone();
    let mut status = String::new();
    loop {
        let snapshots = backend.placeholders();
        let mut app = App::new(snapshots, backend.local_host().to_owned(), anchor.clone());
        app.status = std::mem::take(&mut status);
        let outcome = run_tui(&mut app, backend.clone())?;
        match outcome {
            Outcome::Open { key, launch_pi } => {
                if let Some(path) = &options.result_file {
                    let action = if launch_pi { "pi\n" } else { "" };
                    fs::write(path, format!("{}\n{}\n{action}", key.host, key.name))
                        .with_context(|| format!("could not write {}", path.display()))?;
                    return Ok(());
                }
                anchor = Some(key.clone());
                if let Err(error) = backend.attach(&key, launch_pi) {
                    status = error.to_string();
                }
            }
            Outcome::Rename { key, title } => {
                anchor = Some(key.clone());
                if let Err(error) = backend.rename(&key, &title) {
                    status = error.to_string();
                }
            }
            Outcome::Kill(key) => {
                if let Err(error) = backend.kill(&key) {
                    status = error.to_string();
                    anchor = Some(key);
                } else if anchor.as_ref() == Some(&key) {
                    anchor = None;
                }
            }
            Outcome::Manage {
                key,
                token,
                action,
                target,
            } => {
                let mut guard = TerminalGuard::enter()?;
                app.mode = Mode::Normal;
                app.status = format!("{action}: {} …", key.name);
                guard.terminal.draw(|frame| ui::draw(frame, &app))?;
                if let Err(error) = backend.manage(&key, &token, action, target.as_deref()) {
                    status = error.to_string();
                } else if action == "title" {
                    anchor = Some(key);
                } else if let Some(host) = target {
                    anchor = Some(SessionKey {
                        host,
                        name: key.name,
                    });
                } else if anchor.as_ref() == Some(&key) {
                    anchor = None;
                }
            }
            Outcome::Refresh => {}
            Outcome::Quit => return Ok(()),
        }
    }
}

fn run_tui(app: &mut App, backend: Backend) -> Result<Outcome> {
    let mut guard = TerminalGuard::enter()?;
    let (preview_tx, preview_rx) = mpsc::channel::<PreviewMessage>();
    let mut snapshots = backend.load();
    let mut next_refresh = None;
    let mut follow_anchor = true;
    app.request_preview(backend.clone(), preview_tx.clone(), 200);
    loop {
        while let Ok(message) = preview_rx.try_recv() {
            app.accept_preview(message);
        }
        if next_refresh.is_some_and(|deadline| Instant::now() >= deadline) {
            snapshots = backend.load();
            next_refresh = None;
        }
        let before = app.selected_row_key();
        while next_refresh.is_none() {
            match snapshots.try_recv() {
                Ok(snapshot) => app.update_host(snapshot, follow_anchor),
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => {
                    next_refresh = Some(Instant::now() + Duration::from_secs(2));
                    follow_anchor = false;
                }
            }
        }
        if before != app.selected_row_key() {
            app.request_preview(backend.clone(), preview_tx.clone(), 200);
        }
        guard.terminal.draw(|frame| ui::draw(frame, app))?;
        if !event::poll(Duration::from_millis(50))? {
            continue;
        }
        let Event::Key(key) = event::read()? else {
            continue;
        };
        let before = app.selected_row_key();
        if let Some(outcome) = handle_key(app, key) {
            return Ok(outcome);
        }
        if before != app.selected_row_key() || app.mode != Mode::Normal {
            follow_anchor = false;
        }
        if before != app.selected_row_key() {
            app.request_preview(backend.clone(), preview_tx.clone(), 200);
        }
    }
}

fn handle_key(app: &mut App, key: KeyEvent) -> Option<Outcome> {
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
        return Some(Outcome::Quit);
    }
    match app.mode {
        Mode::Normal => match key.code {
            KeyCode::Up | KeyCode::Char('k') => app.move_selection(-1),
            KeyCode::Down | KeyCode::Char('j') => app.move_selection(1),
            KeyCode::Enter => return app.submit(),
            KeyCode::Char('n') => app.begin_new(),
            KeyCode::Char('r') => app.begin_rename(),
            KeyCode::Char('x') => app.begin_kill(),
            KeyCode::Char('m') => app.begin_manage(Mode::Move),
            KeyCode::Char('s') => app.begin_manage(Mode::Suspend),
            KeyCode::Char('/') => app.begin_filter(),
            KeyCode::Char('R') => return Some(Outcome::Refresh),
            KeyCode::Esc => return Some(app.escape()),
            KeyCode::Char('q') => return Some(Outcome::Quit),
            _ => {}
        },
        Mode::Filter => match key.code {
            KeyCode::Up => app.move_selection(-1),
            KeyCode::Down => app.move_selection(1),
            KeyCode::Enter => return app.submit(),
            KeyCode::Esc => app.cancel_mode(),
            KeyCode::Backspace => app.backspace(),
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                app.clear_input();
            }
            KeyCode::Char(character)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                app.insert(character);
            }
            _ => {}
        },
        Mode::TargetLost => match key.code {
            KeyCode::Enter | KeyCode::Esc => app.cancel_mode(),
            _ => {}
        },
        Mode::New | Mode::Rename => match key.code {
            KeyCode::Char('p')
                if app.mode == Mode::New && key.modifiers == KeyModifiers::CONTROL =>
            {
                return app.submit_new(true);
            }
            KeyCode::Enter => return app.submit(),
            KeyCode::Esc => app.cancel_mode(),
            KeyCode::Backspace => app.backspace(),
            KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                app.clear_input();
            }
            KeyCode::Char(character)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                app.insert(character);
            }
            _ => {}
        },
        Mode::Move => match key.code {
            KeyCode::Down | KeyCode::Char('j') => {
                app.destination = (app.destination + 1) % app.destinations.len()
            }
            KeyCode::Up | KeyCode::Char('k') => {
                app.destination =
                    (app.destination + app.destinations.len() - 1) % app.destinations.len()
            }
            KeyCode::Enter => return app.submit(),
            KeyCode::Esc => app.cancel_mode(),
            _ => {}
        },
        Mode::Suspend => match key.code {
            KeyCode::Char('y') | KeyCode::Enter => return app.submit(),
            KeyCode::Char('n') | KeyCode::Esc => app.cancel_mode(),
            _ => {}
        },
        Mode::ConfirmKill => match key.code {
            KeyCode::Char('y') | KeyCode::Enter => return app.confirm_kill(),
            KeyCode::Char('n') | KeyCode::Esc => app.cancel_mode(),
            _ => {}
        },
    }
    None
}

struct Options {
    anchor: Option<SessionKey>,
    result_file: Option<PathBuf>,
}

impl Options {
    fn parse(backend: &Backend) -> Self {
        let mut anchor = None;
        let mut result_file = None;
        let mut arguments = std::env::args().skip(1);
        while let Some(argument) = arguments.next() {
            match argument.as_str() {
                "--anchor" => {
                    anchor = arguments
                        .next()
                        .and_then(|value| parse_key(&value, backend.local_host()));
                }
                "--result-file" => result_file = arguments.next().map(PathBuf::from),
                _ => {
                    if let Some(value) = argument.strip_prefix("--anchor=") {
                        anchor = parse_key(value, backend.local_host());
                    } else if let Some(value) = argument.strip_prefix("--result-file=") {
                        result_file = Some(PathBuf::from(value));
                    }
                }
            }
        }
        if anchor.is_none() {
            anchor = std::env::var("ZMX_SESSION").ok().map(|name| SessionKey {
                host: backend.local_host().to_owned(),
                name,
            });
        }
        Self {
            anchor,
            result_file,
        }
    }
}

fn parse_key(value: &str, default_host: &str) -> Option<SessionKey> {
    if value.is_empty() {
        return None;
    }
    let (host, name) = value.split_once('/').unwrap_or((default_host, value));
    if host.is_empty() || name.is_empty() {
        None
    } else {
        Some(SessionKey {
            host: host.to_owned(),
            name: name.to_owned(),
        })
    }
}

struct TerminalGuard {
    terminal: Terminal<CrosstermBackend<io::Stdout>>,
}

impl TerminalGuard {
    fn enter() -> Result<Self> {
        enable_raw_mode().context("could not enable terminal raw mode")?;
        execute!(stdout(), EnterAlternateScreen).context("could not enter alternate screen")?;
        let terminal = Terminal::new(CrosstermBackend::new(stdout()))?;
        Ok(Self { terminal })
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let _ = disable_raw_mode();
        let _ = execute!(self.terminal.backend_mut(), LeaveAlternateScreen);
        let _ = self.terminal.show_cursor();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ctrl_p_only_launches_pi_for_a_valid_new_session() {
        let mut app = App::new(vec![], "local".into(), None);
        let ctrl_p = KeyEvent::new(KeyCode::Char('p'), KeyModifiers::CONTROL);
        app.begin_new();
        assert!(handle_key(&mut app, ctrl_p).is_none());
        app.input = " demo ".into();
        assert!(matches!(handle_key(&mut app, ctrl_p),
            Some(Outcome::Open { key, launch_pi: true }) if key.host == "local" && key.name == "demo"));
        app.mode = Mode::Rename;
        assert!(handle_key(&mut app, ctrl_p).is_none());
    }

    #[test]
    fn parses_qualified_and_local_anchors() {
        assert_eq!(
            parse_key("alpha/review", "kikir"),
            Some(SessionKey {
                host: "alpha".to_owned(),
                name: "review".to_owned()
            })
        );
        assert_eq!(
            parse_key("review", "kikir"),
            Some(SessionKey {
                host: "kikir".to_owned(),
                name: "review".to_owned()
            })
        );
    }
}

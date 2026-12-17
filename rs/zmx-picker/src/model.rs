use std::{sync::mpsc::Sender, thread};

use crate::backend::{AgentState, Backend, HostSnapshot, HostState, Session, SessionKey};

#[derive(Clone, Debug)]
pub enum Row {
    Host {
        name: String,
        local: bool,
        state: HostState,
        count: usize,
    },
    Session(Session),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RowKey {
    Host(String),
    Session(SessionKey),
}

impl Row {
    fn key(&self) -> RowKey {
        match self {
            Self::Host { name, .. } => RowKey::Host(name.clone()),
            Self::Session(session) => RowKey::Session(session.key.clone()),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Mode {
    Normal,
    Filter,
    New,
    Rename,
    ConfirmKill,
    Move,
    ConfirmMove,
    TargetLost,
}

#[derive(Clone, Debug)]
pub enum Outcome {
    Open {
        key: SessionKey,
        launch_pi: bool,
    },
    Rename {
        key: SessionKey,
        title: String,
    },
    Kill(SessionKey),
    Manage {
        key: SessionKey,
        token: String,
        action: &'static str,
        target: Option<String>,
    },
    Refresh,
    Quit,
}

#[derive(Debug)]
pub struct PreviewMessage {
    pub generation: u64,
    pub key: SessionKey,
    pub content: String,
}

pub struct App {
    pub rows: Vec<Row>,
    pub selected: usize,
    pub mode: Mode,
    pub input: String,
    pub preview: String,
    pub status: String,
    pub anchor: Option<SessionKey>,
    pub local_host: String,
    pub destinations: Vec<String>,
    pub destination: usize,
    snapshots: Vec<HostSnapshot>,
    filter: String,
    preview_generation: u64,
}

impl App {
    pub fn new(
        snapshots: Vec<HostSnapshot>,
        local_host: String,
        anchor: Option<SessionKey>,
    ) -> Self {
        let mut app = Self {
            rows: Vec::new(),
            selected: 0,
            mode: Mode::Normal,
            input: String::new(),
            preview: "Select a session to load its current screen.".to_owned(),
            status: String::new(),
            anchor,
            local_host,
            destinations: Vec::new(),
            destination: 0,
            snapshots,
            filter: String::new(),
            preview_generation: 0,
        };
        app.rebuild_rows();
        app.restore_selection();
        app
    }

    pub fn selected_session(&self) -> Option<&Session> {
        match self.rows.get(self.selected) {
            Some(Row::Session(session)) => Some(session),
            _ => None,
        }
    }

    pub fn selected_key(&self) -> Option<SessionKey> {
        self.selected_session().map(|session| session.key.clone())
    }

    pub fn selected_row_key(&self) -> Option<RowKey> {
        self.rows.get(self.selected).map(Row::key)
    }

    pub fn selected_host(&self) -> String {
        match self.rows.get(self.selected) {
            Some(Row::Session(session)) => session.key.host.clone(),
            Some(Row::Host { name, .. }) => name.clone(),
            None => self.local_host.clone(),
        }
    }

    pub fn move_selection(&mut self, delta: isize) {
        if self.rows.is_empty() {
            return;
        }
        self.selected =
            (self.selected as isize + delta).rem_euclid(self.rows.len() as isize) as usize;
        self.preview = "Loading preview…".to_owned();
    }

    pub fn begin_filter(&mut self) {
        self.mode = Mode::Filter;
        self.input.clone_from(&self.filter);
    }

    pub fn begin_new(&mut self) {
        self.mode = Mode::New;
        self.input.clear();
    }

    pub fn begin_rename(&mut self) {
        if let Some(session) = self.selected_session().filter(|s| !s.state.unavailable()) {
            self.input = session.title.clone();
            self.mode = Mode::Rename;
        }
    }

    pub fn begin_move(&mut self) {
        let Some(s) = self.selected_session() else {
            return;
        };
        if matches!(s.state, AgentState::Offline | AgentState::Pending) {
            return;
        }
        if s.checkpoint.is_empty() {
            self.status = "Need a thread with a checkpoint.".into();
            return;
        }
        let owner = s.key.host.clone();
        self.destinations = self
            .snapshots
            .iter()
            .filter(|h| {
                matches!(h.state, HostState::Reachable)
                    && (h.name != s.key.host || s.state == AgentState::Saved)
            })
            .map(|h| h.name.clone())
            .collect();
        if self.destinations.is_empty() {
            self.status = "No destination online.".into();
            return;
        }
        self.destination = self
            .destinations
            .iter()
            .position(|h| h == &owner)
            .unwrap_or(0);
        self.status.clear();
        self.mode = Mode::Move;
    }

    pub fn begin_kill(&mut self) {
        if self
            .selected_session()
            .is_some_and(|s| !matches!(s.state, AgentState::Offline | AgentState::Pending))
        {
            self.mode = Mode::ConfirmKill;
        }
    }

    pub fn cancel_mode(&mut self) {
        if self.mode == Mode::Filter && !self.input.is_empty() {
            self.input.clear();
            self.filter.clear();
            self.rebuild_rows();
            self.restore_selection();
        } else {
            self.mode = Mode::Normal;
            self.input.clear();
        }
    }

    pub fn insert(&mut self, character: char) {
        self.input.push(character);
        if self.mode == Mode::Filter {
            self.filter.clone_from(&self.input);
            self.rebuild_rows();
            self.select_default_row();
        }
    }

    pub fn backspace(&mut self) {
        self.input.pop();
        if self.mode == Mode::Filter {
            self.filter.clone_from(&self.input);
            self.rebuild_rows();
            self.select_default_row();
        }
    }

    pub fn clear_input(&mut self) {
        self.input.clear();
        if self.mode == Mode::Filter {
            self.filter.clear();
            self.rebuild_rows();
            self.select_default_row();
        }
    }

    pub fn submit_new(&mut self, launch_pi: bool) -> Option<Outcome> {
        let name = self.input.trim();
        if name.is_empty() {
            self.status = "Session name cannot be empty.".to_owned();
            return None;
        }
        if self.snapshots.iter().any(|host| {
            host.name == self.selected_host()
                && host
                    .sessions
                    .iter()
                    .any(|s| s.key.name == name && s.state.unavailable())
        }) {
            self.status = "Name reserved by a saved thread.".into();
            return None;
        }
        Some(Outcome::Open {
            key: SessionKey {
                host: self.selected_host(),
                name: name.to_owned(),
            },
            launch_pi,
        })
    }

    pub fn submit(&mut self) -> Option<Outcome> {
        match self.mode {
            Mode::Filter => {
                self.filter.clone_from(&self.input);
                self.input.clear();
                self.mode = Mode::Normal;
                None
            }
            Mode::New => self.submit_new(false),
            Mode::Rename => {
                let key = self.selected_key()?;
                let token = &self.selected_session()?.checkpoint;
                if !token.is_empty() {
                    return Some(Outcome::Manage {
                        key,
                        token: token.clone(),
                        action: "title",
                        target: Some(self.input.trim().into()),
                    });
                }
                Some(Outcome::Rename {
                    key,
                    title: self.input.trim().to_owned(),
                })
            }
            Mode::Move | Mode::ConfirmMove => {
                let session = self.selected_session()?;
                if self.mode == Mode::Move
                    && (session.active_jobs > 0 || session.state == AgentState::Working)
                {
                    self.mode = Mode::ConfirmMove;
                    return None;
                }
                Some(Outcome::Manage {
                    key: session.key.clone(),
                    token: session.checkpoint.clone(),
                    action: if self.mode == Mode::ConfirmMove {
                        "interrupt-move"
                    } else {
                        "move"
                    },
                    target: Some(self.destinations[self.destination].clone()),
                })
            }
            Mode::ConfirmKill | Mode::TargetLost => None,
            Mode::Normal => match self.selected_row_key()? {
                RowKey::Host(_) => {
                    self.begin_new();
                    None
                }
                RowKey::Session(_) if self.selected_session()?.state.unavailable() => {
                    self.begin_move();
                    None
                }
                RowKey::Session(key) => Some(Outcome::Open {
                    key,
                    launch_pi: false,
                }),
            },
        }
    }

    pub fn confirm_kill(&self) -> Option<Outcome> {
        if self.mode != Mode::ConfirmKill {
            return None;
        }
        let session = self.selected_session()?;
        if session.checkpoint.is_empty() {
            return self.selected_key().map(Outcome::Kill);
        }
        Some(Outcome::Manage {
            key: session.key.clone(),
            token: session.checkpoint.clone(),
            action: "delete",
            target: None,
        })
    }

    pub fn escape(&self) -> Outcome {
        self.anchor
            .clone()
            .filter(|key| {
                self.snapshots
                    .iter()
                    .flat_map(|h| &h.sessions)
                    .any(|s| &s.key == key && !s.state.unavailable())
            })
            .map_or(Outcome::Quit, |key| Outcome::Open {
                key,
                launch_pi: false,
            })
    }

    pub fn request_preview(
        &mut self,
        backend: Backend,
        sender: Sender<PreviewMessage>,
        lines: usize,
    ) {
        if let Some(s) = self
            .selected_session()
            .cloned()
            .filter(|s| s.state.unavailable())
        {
            self.preview_generation += 1;
            self.preview = match s.state {
                AgentState::Saved => "Saved thread · Enter to choose where to resume.",
                AgentState::Pending => "Move unconfirmed. Inspect both hosts before continuing.",
                _ => "Host offline. Reconnect to verify the thread before resuming.",
            }
            .into();
            return;
        }
        let Some(key) = self.selected_key() else {
            self.preview_generation += 1;
            self.preview = match self.rows.get(self.selected) {
                Some(Row::Host { name, .. }) => {
                    format!("Press Enter or n to create a session on {name}.")
                }
                _ => "No sessions match this view.".to_owned(),
            };
            return;
        };
        self.preview_generation += 1;
        let generation = self.preview_generation;
        self.preview = "Loading preview…".to_owned();
        thread::spawn(move || {
            let content = backend
                .preview(&key, lines)
                .unwrap_or_else(|error| format!("Preview unavailable: {error}"));
            let _ = sender.send(PreviewMessage {
                generation,
                key,
                content,
            });
        });
    }

    pub fn accept_preview(&mut self, message: PreviewMessage) {
        if message.generation == self.preview_generation
            && self.selected_key().as_ref() == Some(&message.key)
        {
            self.preview = if message.content.trim().is_empty() {
                "The current screen is empty.".to_owned()
            } else {
                message.content
            };
        }
    }

    pub fn counts(&self) -> (usize, usize) {
        let hosts = self
            .snapshots
            .iter()
            .filter(|host| matches!(host.state, HostState::Reachable))
            .count();
        let sessions = self.snapshots.iter().map(|host| host.sessions.len()).sum();
        (hosts, sessions)
    }

    pub fn update_host(&mut self, snapshot: HostSnapshot, follow_anchor: bool) {
        let Some(host) = self
            .snapshots
            .iter()
            .position(|host| host.name == snapshot.name)
        else {
            return;
        };
        // Prefer the first available session until the original session arrives.
        let restore = follow_anchor
            && (self.selected_session().is_none()
                || snapshot
                    .sessions
                    .iter()
                    .any(|s| Some(&s.key) == self.anchor.as_ref()));
        self.snapshots[host] = snapshot;
        self.refresh_rows(restore);
    }

    #[cfg(test)]
    fn replace_snapshots(&mut self, snapshots: Vec<HostSnapshot>) {
        self.snapshots = snapshots;
        self.refresh_rows(false);
    }

    fn refresh_rows(&mut self, restore: bool) {
        let selected = self.selected_row_key();
        let previous = self
            .selected_session()
            .map(|s| (s.checkpoint.clone(), s.state.unavailable()));
        let create_host = (self.mode == Mode::New).then(|| self.selected_host());
        self.rebuild_rows();
        if restore {
            self.restore_selection();
            return;
        }
        if let Some(index) = self.rows.iter().position(|row| Some(row.key()) == selected) {
            self.selected = index;
            if matches!(
                self.mode,
                Mode::Move | Mode::ConfirmMove | Mode::ConfirmKill | Mode::Rename
            ) && previous
                != self
                    .selected_session()
                    .map(|s| (s.checkpoint.clone(), s.state.unavailable()))
            {
                self.mode = Mode::TargetLost;
            }
            return;
        }
        // Creation targets the host, so losing just its selected session is harmless.
        if let Some(host) = &create_host
            && let Some(index) = self
                .rows
                .iter()
                .position(|row| matches!(row, Row::Host { name, .. } if name == host))
        {
            self.selected = index;
            return;
        }
        self.select_default_row();
        if matches!(
            self.mode,
            Mode::Rename | Mode::ConfirmKill | Mode::Move | Mode::ConfirmMove
        ) || create_host.is_some_and(|host| host != self.selected_host())
        {
            // Stay modal so a queued Enter cannot attach to the fallback session.
            self.mode = Mode::TargetLost;
            self.input.clear();
        }
    }

    fn rebuild_rows(&mut self) {
        let query = self.filter.to_lowercase();
        self.rows.clear();
        // Sort the view, not the snapshots: connection results can arrive out of order.
        let mut hosts = self.snapshots.iter().collect::<Vec<_>>();
        hosts.sort_by_key(|host| !matches!(host.state, HostState::Reachable));
        for host in hosts {
            let host_matches = host.name.to_lowercase().contains(&query);
            let sessions = host
                .sessions
                .iter()
                .filter(|session| {
                    query.is_empty()
                        || host_matches
                        || session.title.to_lowercase().contains(&query)
                        || session.key.name.to_lowercase().contains(&query)
                        || state_label(session.state).contains(&query)
                })
                .cloned()
                .collect::<Vec<_>>();
            if !query.is_empty() && !host_matches && sessions.is_empty() {
                continue;
            }
            self.rows.push(Row::Host {
                name: host.name.clone(),
                local: host.local,
                state: host.state.clone(),
                count: sessions.len(),
            });
            self.rows.extend(sessions.into_iter().map(Row::Session));
        }
    }

    fn restore_selection(&mut self) {
        let target = self.anchor.as_ref();
        if let Some(index) = self.rows.iter().position(|row| match row {
            Row::Session(session) => Some(&session.key) == target,
            Row::Host { .. } => false,
        }) {
            self.selected = index;
        } else {
            self.select_default_row();
        }
    }

    fn select_default_row(&mut self) {
        self.selected = self
            .rows
            .iter()
            .position(|row| matches!(row, Row::Session(_)))
            .unwrap_or(0);
    }
}

pub fn state_label(state: AgentState) -> &'static str {
    match state {
        AgentState::Waiting => "waiting",
        AgentState::Working => "working",
        AgentState::Idle => "idle",
        AgentState::Saved => "saved",
        AgentState::Offline => "offline",
        AgentState::Pending => "pending",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossterm::event::KeyCode;

    fn session(host: &str, name: &str, title: &str, state: AgentState) -> Session {
        Session {
            key: SessionKey {
                host: host.to_owned(),
                name: name.to_owned(),
            },
            title: title.to_owned(),
            clients: 0,
            state,
            active_jobs: 0,
            background: 0,
            subagents: 0,
            compacting: false,
            checkpoint: String::new(),
        }
    }

    fn app() -> App {
        App::new(
            vec![HostSnapshot {
                name: "kikir".to_owned(),
                local: true,
                state: HostState::Reachable,
                sessions: vec![
                    session("kikir", "one", "billing review", AgentState::Waiting),
                    session("kikir", "two", "music", AgentState::Idle),
                ],
            }],
            "kikir".to_owned(),
            None,
        )
    }

    #[test]
    fn saved_threads_resume_but_offline_threads_never_attach() {
        let mut app = app();
        app.snapshots[0].sessions[0].state = AgentState::Saved;
        app.snapshots[0].sessions[0].checkpoint = "stable:saved".into();
        app.refresh_rows(false);
        app.anchor = app.selected_key();
        assert!(matches!(app.escape(), Outcome::Quit));
        assert!(app.submit().is_none());
        assert_eq!(app.mode, Mode::Move);
        assert!(
            matches!(app.submit(), Some(Outcome::Manage {target: Some(host),..}) if host == "kikir")
        );
        app.snapshots[0].sessions[0].state = AgentState::Offline;
        app.cancel_mode();
        app.refresh_rows(false);
        assert!(app.submit().is_none());
        app.begin_kill();
        assert_eq!(app.mode, Mode::Normal);
    }

    #[test]
    fn attached_idle_moves_immediately_but_work_requires_confirmation() {
        for (state, jobs, confirm) in [
            (AgentState::Idle, 0, false),
            (AgentState::Waiting, 0, false),
            (AgentState::Working, 0, true),
            (AgentState::Waiting, 2, true),
        ] {
            let mut app = app();
            let s = &mut app.snapshots[0].sessions[0];
            s.checkpoint = "stable".into();
            s.clients = 2;
            s.state = state;
            s.active_jobs = jobs;
            app.snapshots.push(other_host());
            app.refresh_rows(false);
            app.begin_move();
            if confirm {
                assert!(app.submit().is_none());
                assert_eq!(app.mode, Mode::ConfirmMove);
                app.cancel_mode();
                assert_eq!(app.mode, Mode::Normal);
                app.begin_move();
                assert!(app.submit().is_none());
            }
            let Some(Outcome::Manage { action, .. }) = app.submit() else {
                panic!("expected move")
            };
            assert_eq!(action, if confirm { "interrupt-move" } else { "move" });
        }
    }

    #[test]
    fn move_cancels_on_same_name_replacement() {
        let mut app = app();
        app.snapshots.push(other_host());
        app.snapshots[0].sessions[0].checkpoint = "first".into();
        app.refresh_rows(false);
        app.begin_move();
        assert_eq!(app.mode, Mode::Move);
        app.snapshots[0].sessions[0].checkpoint = "second".into();
        app.refresh_rows(false);
        assert_eq!(app.mode, Mode::TargetLost);
        assert!(app.submit().is_none());
    }

    #[test]
    fn late_anchor_only_takes_focus_before_navigation() {
        for navigate in [false, true] {
            let local = app().snapshots.remove(0);
            let remote = other_host();
            let anchor = remote.sessions[0].key.clone();
            // The second host in display order responds first.
            let pending = [&remote, &local]
                .into_iter()
                .map(|host| HostSnapshot {
                    state: HostState::Connecting,
                    sessions: Vec::new(),
                    ..host.clone()
                })
                .collect();
            let mut app = App::new(pending, local.name.clone(), Some(anchor.clone()));
            app.update_host(local, true);
            assert_eq!(app.selected_key().unwrap().name, "one");
            if navigate {
                app.move_selection(1);
            }
            let selected = app.selected_key().unwrap();
            app.update_host(remote, !navigate);
            assert_eq!(
                app.selected_key(),
                Some(if navigate { selected } else { anchor })
            );
        }
    }

    #[test]
    fn filter_matches_title_and_state() {
        let mut app = app();
        app.begin_filter();
        for character in "waiting".chars() {
            app.insert(character);
        }
        assert_eq!(app.rows.len(), 2);
        assert_eq!(app.selected_key().unwrap().name, "one");
    }

    #[test]
    fn navigation_includes_host_rows() {
        let mut app = app();
        assert_eq!(app.selected_key().unwrap().name, "one");
        app.move_selection(1);
        assert_eq!(app.selected_key().unwrap().name, "two");
        app.move_selection(1);
        assert_eq!(
            app.selected_row_key(),
            Some(RowKey::Host("kikir".to_owned()))
        );
        app.move_selection(1);
        assert_eq!(app.selected_key().unwrap().name, "one");
    }

    #[test]
    fn empty_host_can_start_creation_and_survives_refresh() {
        let snapshots = vec![
            HostSnapshot {
                name: "alpha".to_owned(),
                local: false,
                state: HostState::Reachable,
                sessions: Vec::new(),
            },
            HostSnapshot {
                name: "kikir".to_owned(),
                local: true,
                state: HostState::Reachable,
                sessions: vec![session("kikir", "one", "review", AgentState::Idle)],
            },
        ];
        let mut app = App::new(snapshots.clone(), "kikir".to_owned(), None);
        app.move_selection(1);
        assert_eq!(
            app.selected_row_key(),
            Some(RowKey::Host("alpha".to_owned()))
        );
        assert!(app.submit().is_none());
        assert_eq!(app.mode, Mode::New);
        app.replace_snapshots(snapshots);
        assert_eq!(
            app.selected_row_key(),
            Some(RowKey::Host("alpha".to_owned()))
        );
        app.insert('x');
        assert!(matches!(
            app.submit(),
            Some(Outcome::Open { key, launch_pi: false }) if key.host == "alpha" && key.name == "x"
        ));
    }

    #[test]
    fn filter_can_select_an_empty_host_by_name() {
        let mut app = App::new(
            vec![HostSnapshot {
                name: "alpha".to_owned(),
                local: false,
                state: HostState::Reachable,
                sessions: Vec::new(),
            }],
            "kikir".to_owned(),
            None,
        );
        app.begin_filter();
        for character in "alpha".chars() {
            app.insert(character);
        }
        assert_eq!(app.rows.len(), 1);
        assert_eq!(
            app.selected_row_key(),
            Some(RowKey::Host("alpha".to_owned()))
        );
    }

    #[test]
    fn close_confirmation_cannot_follow_the_fallback_session() {
        for key in [KeyCode::Char('y'), KeyCode::Enter] {
            let mut app = app();
            app.move_selection(1);
            app.begin_kill();
            let mut snapshots = app.snapshots.clone();
            snapshots[0].sessions.pop();
            app.replace_snapshots(snapshots);
            assert_eq!(app.selected_key().unwrap().name, "one");
            let outcome = crate::handle_key(&mut app, key.into());
            assert!(outcome.is_none(), "unexpected action: {outcome:?}");
            assert!(app.confirm_kill().is_none());
            if key == KeyCode::Char('y') {
                assert_eq!(app.mode, Mode::TargetLost);
                assert!(crate::handle_key(&mut app, KeyCode::Esc.into()).is_none());
            }
            assert_eq!(app.mode, Mode::Normal);
        }
    }

    fn other_host() -> HostSnapshot {
        HostSnapshot {
            name: "alpha".to_owned(),
            local: false,
            state: HostState::Reachable,
            sessions: vec![session("alpha", "one", "other", AgentState::Idle)],
        }
    }

    #[test]
    fn refresh_cannot_redirect_rename_or_creation_to_another_host() {
        for begin in [App::begin_rename, App::begin_new] {
            let mut app = app();
            begin(&mut app);
            app.insert('x');
            app.replace_snapshots(vec![other_host()]);
            let outcome = crate::handle_key(&mut app, KeyCode::Enter.into());
            assert!(outcome.is_none(), "unexpected action: {outcome:?}");
            assert_eq!(app.mode, Mode::Normal);
        }
    }

    #[test]
    fn creation_keeps_its_host_when_the_selected_session_disappears() {
        let mut app = app();
        app.begin_new();
        app.insert('x');
        let mut snapshots = app.snapshots.clone();
        snapshots[0].sessions.clear();
        snapshots.push(other_host());
        app.replace_snapshots(snapshots);
        assert!(matches!(
            app.submit(),
            Some(Outcome::Open { key, launch_pi: false }) if key.host == "kikir" && key.name == "x"
        ));
    }

    #[test]
    fn close_confirmation_follows_the_same_session_across_reordering() {
        let mut app = app();
        app.begin_kill();
        let mut snapshots = app.snapshots.clone();
        snapshots[0].sessions.reverse();
        app.replace_snapshots(snapshots);
        assert!(matches!(app.confirm_kill(), Some(Outcome::Kill(key)) if key.name == "one"));
    }

    #[test]
    fn refresh_does_not_treat_dialog_text_as_a_filter() {
        let mut app = app();
        app.begin_rename();
        app.replace_snapshots(vec![HostSnapshot {
            name: "kikir".to_owned(),
            local: true,
            state: HostState::Reachable,
            sessions: vec![
                session("kikir", "one", "billing review", AgentState::Waiting),
                session("kikir", "two", "music", AgentState::Idle),
            ],
        }]);
        assert_eq!(app.rows.len(), 3);
        assert_eq!(app.selected_key().unwrap().name, "one");
    }
}

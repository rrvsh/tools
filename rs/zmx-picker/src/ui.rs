use ratatui::{
    Frame,
    layout::{Alignment, Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Clear, HighlightSpacing, List, ListItem, ListState, Paragraph},
};

use crate::{
    backend::{AgentState, HostState},
    model::{App, Mode, Row},
};

const ACCENT: Color = Color::Rgb(122, 162, 247);
const MUTED: Color = Color::Rgb(105, 112, 134);
const WAITING: Color = Color::Rgb(224, 175, 104);
const WORKING: Color = Color::Rgb(158, 206, 106);
const DANGER: Color = Color::Rgb(247, 118, 142);

pub fn draw(frame: &mut Frame, app: &App) {
    let area = frame.area();
    let layout = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(3),
            Constraint::Min(8),
            Constraint::Length(2),
        ])
        .split(area);
    draw_header(frame, app, layout[0]);
    draw_body(frame, app, layout[1]);
    draw_footer(frame, app, layout[2]);
    match app.mode {
        Mode::New => draw_input_modal(
            frame,
            "New session",
            "example: api-review",
            &app.input,
            Some(" ↵ Create   Ctrl-P Create + Pi "),
        ),
        Mode::Rename => draw_input_modal(
            frame,
            "Rename session",
            "example: billing-review",
            &app.input,
            None,
        ),
        Mode::Move => {
            let session = app.selected_session().expect("move selection");
            let verb = if session.state == AgentState::Saved {
                "Resume"
            } else {
                "Move"
            };
            let area = centered(60, app.destinations.len() as u16 + 4, frame.area());
            frame.render_widget(Clear, area);
            let items = app.destinations.iter().map(|h| ListItem::new(h.as_str()));
            frame.render_stateful_widget(
                List::new(items)
                    .block(
                        Block::default()
                            .title(format!(" {verb} {} on ", session.title))
                            .borders(Borders::ALL)
                            .border_style(Style::default().fg(ACCENT)),
                    )
                    .highlight_symbol(" › ")
                    .highlight_style(Style::default().fg(ACCENT)),
                area,
                &mut ListState::default().with_selected(Some(app.destination)),
            );
        }
        Mode::ConfirmMove => {
            let s = app.selected_session().expect("move selection");
            draw_alert_modal(
                frame,
                "Interrupt and move?",
                &format!(
                    "{} → {}\nPi: {} · attached: {}\nBackground: {} · subagents: {} · compacting: {}\n\nStop active work and request continuation?",
                    s.title,
                    app.destinations[app.destination],
                    crate::model::state_label(s.state),
                    s.clients,
                    s.background,
                    s.subagents,
                    s.compacting
                ),
            );
        }
        Mode::ConfirmKill => {
            let name = app
                .selected_session()
                .map_or("this session", |session| &session.title);
            draw_alert_modal(
                frame,
                "Delete thread",
                &format!("Delete {name}?\n\nStops the session and removes its checkpoint."),
            );
        }
        Mode::TargetLost => draw_alert_modal(
            frame,
            "Action canceled",
            "Selection changed on refresh.\n\nPress Enter or Esc to dismiss.",
        ),
        Mode::Normal | Mode::Filter => {}
    }
}

fn draw_header(frame: &mut Frame, app: &App, area: Rect) {
    let (hosts, sessions) = app.counts();
    let title = Line::from(vec![
        Span::styled(
            " zmx ",
            Style::default()
                .fg(Color::Black)
                .bg(ACCENT)
                .add_modifier(Modifier::BOLD),
        ),
        Span::raw("  "),
        Span::styled(
            format!("{hosts} hosts · {sessions} sessions"),
            Style::default().fg(MUTED),
        ),
    ]);
    let filter = if app.mode == Mode::Filter {
        let value = if app.input.is_empty() {
            "example: review"
        } else {
            &app.input
        };
        Line::from(vec![
            Span::styled(" Filter ", Style::default().fg(Color::Black).bg(WAITING)),
            Span::raw(" "),
            Span::styled(
                value,
                Style::default().fg(if app.input.is_empty() {
                    MUTED
                } else {
                    Color::White
                }),
            ),
        ])
    } else {
        Line::default()
    };
    let columns = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Percentage(55), Constraint::Percentage(45)])
        .split(area);
    frame.render_widget(
        Paragraph::new(title).block(Block::default().borders(Borders::BOTTOM)),
        columns[0],
    );
    frame.render_widget(
        Paragraph::new(filter)
            .alignment(Alignment::Right)
            .block(Block::default().borders(Borders::BOTTOM)),
        columns[1],
    );
}

fn draw_body(frame: &mut Frame, app: &App, area: Rect) {
    let columns = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Percentage(43), Constraint::Percentage(57)])
        .split(area);
    let block = Block::default().title(" Sessions ").borders(Borders::RIGHT);
    let area = block.inner(columns[0]);
    frame.render_widget(block, columns[0]);
    let split = app
        .rows
        .iter()
        .position(|row| {
            matches!(
                row,
                Row::Host {
                    state: HostState::Connecting | HostState::Unreachable(_),
                    ..
                }
            )
        })
        .unwrap_or(app.rows.len());
    let (online, unavailable) = app.rows.split_at(split);
    // Fall back to one scrolling list if both panes and the divider cannot fit.
    if unavailable.is_empty() || area.height < 3 {
        draw_list(frame, area, &app.rows, Some(app.selected));
    } else {
        let height = u16::try_from(unavailable.len())
            .unwrap_or(u16::MAX)
            .min(area.height - 2);
        let [top, bottom] =
            Layout::vertical([Constraint::Fill(1), Constraint::Length(height + 1)]).areas(area);
        draw_list(
            frame,
            top,
            online,
            (app.selected < split).then_some(app.selected),
        );
        let divider = Block::default()
            .borders(Borders::TOP)
            .border_style(Style::default().fg(MUTED));
        let inner = divider.inner(bottom);
        frame.render_widget(divider, bottom);
        draw_list(frame, inner, unavailable, app.selected.checked_sub(split));
    }
    let preview = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Length(1), Constraint::Min(0)])
        .split(columns[1]);
    let preview_title = match app.rows.get(app.selected) {
        Some(Row::Host { name, .. }) => format!(" {name} "),
        Some(Row::Session(session)) => format!(" {} · {} ", session.key.host, session.title),
        None => " Preview ".to_owned(),
    };
    frame.render_widget(
        Paragraph::new(preview_title).style(Style::default().add_modifier(Modifier::BOLD)),
        preview[0],
    );
    frame.render_widget(
        Paragraph::new(visible_tail(&app.preview, usize::from(preview[1].height))),
        preview[1],
    );
}

fn draw_list(frame: &mut Frame, area: Rect, rows: &[Row], selected: Option<usize>) {
    let list = List::new(rows.iter().map(render_row))
        .highlight_spacing(HighlightSpacing::Always)
        .highlight_style(
            Style::default()
                .bg(Color::Rgb(41, 46, 66))
                .add_modifier(Modifier::BOLD),
        )
        .highlight_symbol("▌");
    let mut state = ListState::default().with_selected(selected);
    frame.render_stateful_widget(list, area, &mut state);
}

fn visible_tail(content: &str, lines: usize) -> String {
    let mut tail = content.lines().rev().take(lines).collect::<Vec<_>>();
    tail.reverse();
    tail.join("\n")
}

fn render_row(row: &Row) -> ListItem<'static> {
    match row {
        Row::Host {
            name,
            local,
            state,
            count,
        } => {
            let status = match state {
                HostState::Connecting => "connecting".to_owned(),
                HostState::Reachable if *local => "local".to_owned(),
                HostState::Reachable => "online".to_owned(),
                HostState::Unreachable(error) => format!("offline · {error}"),
            };
            ListItem::new(Line::from(vec![
                Span::styled(
                    name.to_uppercase(),
                    Style::default().fg(ACCENT).add_modifier(Modifier::BOLD),
                ),
                Span::styled(format!("  {status} · {count}"), Style::default().fg(MUTED)),
            ]))
        }
        Row::Session(session) => {
            let (marker, color) = session_marker(session.state, session.active_jobs);
            let clients = if session.state.unavailable() {
                format!("  {}", crate::model::state_label(session.state))
            } else if session.clients > 0 {
                format!("  {} attached", session.clients)
            } else {
                String::new()
            };
            ListItem::new(Line::from(vec![
                Span::raw("  "),
                Span::styled(
                    format!("{marker} "),
                    Style::default().fg(color).add_modifier(Modifier::BOLD),
                ),
                Span::styled(session.title.clone(), Style::default().fg(Color::White)),
                Span::styled(clients, Style::default().fg(MUTED)),
            ]))
        }
    }
}

fn session_marker(state: AgentState, active_jobs: usize) -> (&'static str, Color) {
    if active_jobs > 0 {
        return ("◆", ACCENT);
    }
    match state {
        AgentState::Waiting => ("!", WAITING),
        AgentState::Working => ("●", WORKING),
        AgentState::Idle => ("·", MUTED),
        AgentState::Saved => ("○", ACCENT),
        AgentState::Offline => ("○", MUTED),
        AgentState::Pending => ("!", DANGER),
    }
}

fn draw_footer(frame: &mut Frame, app: &App, area: Rect) {
    let help = match app.mode {
        Mode::Filter => "type to filter  ↵ keep  esc clear/back",
        Mode::Normal => {
            "↵ open  n new  m move  r rename  x delete  / filter  R refresh  esc return  q quit"
        }
        Mode::New => "↵ create  ctrl-p create + Pi  ctrl-u clear  esc cancel",
        Mode::Rename => "↵ confirm  ctrl-u clear  esc cancel",
        Mode::Move => "↑↓ host  ↵ transfer thread and Pi history  esc cancel",
        Mode::ConfirmMove => "Enter/y interrupt and move  n/esc cancel",
        Mode::ConfirmKill => "y delete thread  n/esc cancel",
        Mode::TargetLost => "↵/esc dismiss",
    };
    let line = if app.status.is_empty() {
        Line::styled(help, Style::default().fg(MUTED))
    } else {
        Line::from(vec![
            Span::styled(format!("{}  ", app.status), Style::default().fg(DANGER)),
            Span::styled(help, Style::default().fg(MUTED)),
        ])
    };
    frame.render_widget(Paragraph::new(line).alignment(Alignment::Center), area);
}

fn draw_input_modal(
    frame: &mut Frame,
    title: &str,
    placeholder: &str,
    input: &str,
    actions: Option<&str>,
) {
    let area = centered(64, 7, frame.area());
    frame.render_widget(Clear, area);
    let mut block = Block::default()
        .title(format!(" {title} "))
        .borders(Borders::ALL)
        .border_style(Style::default().fg(ACCENT));
    if let Some(actions) = actions {
        block = block.title_bottom(actions);
    }
    let value = if input.is_empty() { placeholder } else { input };
    frame.render_widget(
        Paragraph::new(value)
            .style(Style::default().fg(if input.is_empty() {
                MUTED
            } else {
                Color::White
            }))
            .block(block),
        area,
    );
}

fn draw_alert_modal(frame: &mut Frame, title: &str, message: &str) {
    let area = centered(60, 7, frame.area());
    frame.render_widget(Clear, area);
    frame.render_widget(
        Paragraph::new(message).alignment(Alignment::Center).block(
            Block::default()
                .title(format!(" {title} "))
                .borders(Borders::ALL)
                .border_style(Style::default().fg(DANGER)),
        ),
        area,
    );
}

fn centered(width_percent: u16, height: u16, area: Rect) -> Rect {
    let vertical = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(area.height.saturating_sub(height) / 2),
            Constraint::Length(height),
            Constraint::Min(0),
        ])
        .split(area);
    Layout::default()
        .direction(Direction::Horizontal)
        .constraints([
            Constraint::Percentage((100 - width_percent) / 2),
            Constraint::Percentage(width_percent),
            Constraint::Min(0),
        ])
        .split(vertical[1])[1]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_reachable_hosts_move_up_from_the_bottom_pane() {
        use crate::backend::HostSnapshot;
        use ratatui::{Terminal, backend::TestBackend};

        let host = |name: &str, state| HostSnapshot {
            name: name.to_owned(),
            local: false,
            state,
            sessions: Vec::new(),
        };
        let snapshots = vec![
            host("alpha", HostState::Connecting),
            host("kikir", HostState::Reachable),
            host("beta", HostState::Connecting),
        ];
        let mut app = App::new(snapshots, "kikir".into(), None);
        assert_eq!(app.selected_host(), "kikir");
        app.move_selection(1);
        assert_eq!(app.selected_host(), "alpha");

        let mut terminal = Terminal::new(TestBackend::new(80, 10)).unwrap();
        terminal
            .draw(|frame| draw_body(frame, &app, frame.area()))
            .unwrap();
        let buffer = terminal.backend().buffer();
        assert_eq!(buffer[(1, 1)].symbol(), "K");
        assert_eq!(buffer[(0, 7)].symbol(), "─");
        assert_eq!(buffer[(0, 7)].fg, MUTED);
        assert_eq!(buffer[(0, 8)].symbol(), "▌");
        assert_eq!(buffer[(1, 8)].symbol(), "A");
        assert_eq!(buffer[(1, 9)].symbol(), "B");

        app.update_host(
            host("alpha", HostState::Unreachable("timeout".into())),
            false,
        );
        terminal
            .draw(|frame| draw_body(frame, &app, frame.area()))
            .unwrap();
        assert_eq!(terminal.backend().buffer()[(0, 8)].symbol(), "▌");
        assert_eq!(app.selected_host(), "alpha");

        app.update_host(host("beta", HostState::Reachable), false);
        terminal
            .draw(|frame| draw_body(frame, &app, frame.area()))
            .unwrap();
        let buffer = terminal.backend().buffer();
        assert_eq!(buffer[(1, 2)].symbol(), "B");
        assert_eq!(buffer[(0, 9)].symbol(), "▌");
        assert_eq!(app.selected_host(), "alpha");

        app.begin_filter();
        app.insert('k');
        terminal
            .draw(|frame| draw_body(frame, &app, frame.area()))
            .unwrap();
        assert_eq!(terminal.backend().buffer()[(0, 8)].symbol(), " ");
    }

    #[test]
    fn active_jobs_take_marker_priority() {
        assert_eq!(session_marker(AgentState::Waiting, 1), ("◆", ACCENT));
        assert_eq!(session_marker(AgentState::Working, 2), ("◆", ACCENT));
        assert_eq!(session_marker(AgentState::Waiting, 0), ("!", WAITING));
        assert_eq!(session_marker(AgentState::Working, 0), ("●", WORKING));
        assert_eq!(session_marker(AgentState::Idle, 0), ("·", MUTED));
    }

    #[test]
    fn preview_uses_the_last_visible_lines() {
        let content = (1..=100)
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        assert_eq!(
            visible_tail(&content, 10),
            (91..=100)
                .map(|line| line.to_string())
                .collect::<Vec<_>>()
                .join("\n")
        );
    }

    #[test]
    fn short_preview_is_unchanged() {
        assert_eq!(visible_tail("one\ntwo", 10), "one\ntwo");
    }
}

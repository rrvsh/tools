use ratatui::{
    Frame,
    layout::{Alignment, Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph},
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
        Mode::New => draw_input_modal(frame, "New session", "example: api-review", &app.input),
        Mode::Rename => draw_input_modal(
            frame,
            "Rename session",
            "example: billing-review",
            &app.input,
        ),
        Mode::ConfirmKill => {
            let name = app
                .selected_session()
                .map_or("this session", |session| &session.title);
            draw_alert_modal(
                frame,
                "Confirm close",
                &format!("Close {name}?\n\nThis terminates the session and its processes."),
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
    let items = app.rows.iter().map(render_row).collect::<Vec<_>>();
    let list = List::new(items)
        .block(Block::default().title(" Sessions ").borders(Borders::RIGHT))
        .highlight_style(
            Style::default()
                .bg(Color::Rgb(41, 46, 66))
                .add_modifier(Modifier::BOLD),
        )
        .highlight_symbol("▌");
    let mut state = ListState::default().with_selected(Some(app.selected));
    frame.render_stateful_widget(list, columns[0], &mut state);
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
            let (marker, color) = session_marker(session.state, session.active_subagents);
            let clients = if session.clients > 0 {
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

fn session_marker(state: AgentState, active_subagents: usize) -> (&'static str, Color) {
    if active_subagents > 0 {
        return ("◆", ACCENT);
    }
    match state {
        AgentState::Waiting => ("!", WAITING),
        AgentState::Working => ("●", WORKING),
        AgentState::Idle => ("·", MUTED),
    }
}

fn draw_footer(frame: &mut Frame, app: &App, area: Rect) {
    let help = match app.mode {
        Mode::Filter => "type to filter  ↵ keep  esc clear/back",
        Mode::Normal => "↵ open  n new  r rename  x close  / filter  R refresh  esc return  q quit",
        Mode::New | Mode::Rename => "↵ confirm  ctrl-u clear  esc cancel",
        Mode::ConfirmKill => "y close session  n/esc cancel",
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

fn draw_input_modal(frame: &mut Frame, title: &str, placeholder: &str, input: &str) {
    let area = centered(64, 7, frame.area());
    frame.render_widget(Clear, area);
    let value = if input.is_empty() { placeholder } else { input };
    frame.render_widget(
        Paragraph::new(value)
            .style(Style::default().fg(if input.is_empty() {
                MUTED
            } else {
                Color::White
            }))
            .block(
                Block::default()
                    .title(format!(" {title} "))
                    .borders(Borders::ALL)
                    .border_style(Style::default().fg(ACCENT)),
            ),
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
    fn active_subagents_take_marker_priority() {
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

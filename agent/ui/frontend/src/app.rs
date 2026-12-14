//! Renderer state and immediate-mode drawing.

use ratatui::{
    layout::{Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, List, ListItem, Paragraph, Wrap},
    Frame,
};

use crate::protocol::TranscriptEntry;

pub struct DialogState {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub options: Vec<String>,
    pub selected: usize,
    pub input: String,
}

pub struct App {
    pub transcript: Vec<TranscriptEntry>,
    pub scroll: usize,
    pub follow: bool,
    pub status: String,
    pub status_kind: String,
    pub widgets: Vec<(String, Vec<String>)>,
    pub dialog: Option<DialogState>,
    pub should_exit: bool,
}

impl App {
    pub fn new() -> Self {
        Self {
            transcript: Vec::new(),
            scroll: 0,
            follow: true,
            status: String::new(),
            status_kind: "info".into(),
            widgets: Vec::new(),
            dialog: None,
            should_exit: false,
        }
    }

    fn role_style(role: &str) -> Style {
        match role {
            "user" => Style::default().fg(Color::Cyan),
            "assistant" => Style::default().fg(Color::White),
            "tool" => Style::default().fg(Color::DarkGray),
            "error" => Style::default().fg(Color::Red),
            _ => Style::default().fg(Color::Gray),
        }
    }

    fn status_style(&self) -> Style {
        match self.status_kind.as_str() {
            "error" => Style::default().fg(Color::Red).add_modifier(Modifier::BOLD),
            "warn" => Style::default().fg(Color::Yellow),
            _ => Style::default().fg(Color::Green),
        }
    }

    pub fn draw(&mut self, f: &mut Frame) {
        let area = f.area();
        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Min(3),
                Constraint::Length(if self.status.is_empty() { 0 } else { 1 }),
                Constraint::Length(self.widget_lines_len() as u16),
                Constraint::Length(1),
            ])
            .split(area);

        self.draw_transcript(f, chunks[0]);
        if !self.status.is_empty() {
            f.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    format!(" {} ", self.status),
                    self.status_style(),
                )))
                .style(Style::default().bg(Color::DarkGray)),
                chunks[1],
            );
        }
        self.draw_widgets(f, chunks[2]);
        f.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " pi ",
                Style::default().fg(Color::Black).bg(Color::Cyan),
            )))
            .style(Style::default().bg(Color::DarkGray)),
            chunks[3],
        );

        if self.dialog.is_some() {
            self.draw_dialog(f, area);
        }
    }

    fn widget_lines_len(&self) -> u16 {
        self.widgets.iter().map(|(_, l)| l.len()).sum::<usize>() as u16
    }

    fn draw_transcript(&mut self, f: &mut Frame, area: Rect) {
        let visible = area.height as usize;
        if self.follow {
            self.scroll = self.transcript.len().saturating_sub(visible);
        }
        self.scroll = self.scroll.min(self.transcript.len().saturating_sub(visible));
        let window = &self.transcript[self.scroll..];
        let items: Vec<ListItem> = window
            .iter()
            .map(|e| {
                let head = format!("[{}]", e.role);
                let mut lines = vec![Line::from(Span::styled(
                    head,
                    Self::role_style(&e.role).add_modifier(Modifier::BOLD),
                ))];
                for l in e.text.lines() {
                    lines.push(Line::from(Span::styled(l.to_string(), Self::role_style(&e.role))));
                }
                ListItem::new(lines)
            })
            .collect();

        let list = List::new(items).block(
            Block::default()
                .borders(Borders::BOTTOM)
                .border_style(Style::default().fg(Color::DarkGray)),
        );
        f.render_widget(list, area);
    }

    fn draw_widgets(&mut self, f: &mut Frame, area: Rect) {
        if area.height == 0 {
            return;
        }
        let mut y = area.y;
        for (_, lines) in &self.widgets {
            for l in lines {
                if y >= area.y + area.height {
                    break;
                }
                f.render_widget(
                    Paragraph::new(Line::from(Span::styled(
                        l.clone(),
                        Style::default().fg(Color::Magenta),
                    ))),
                    Rect::new(area.x, y, area.width, 1),
                );
                y += 1;
            }
        }
    }

    fn draw_dialog(&self, f: &mut Frame, area: Rect) {
        let d = self.dialog.as_ref().unwrap();
        let w = area.width.min(60);
        let h = match d.kind.as_str() {
            "select" => (d.options.len() as u16 + 2).min(area.height),
            _ => 3,
        };
        let popup = Rect::new(
            area.x + (area.width - w) / 2,
            area.y + (area.height - h) / 2,
            w,
            h,
        );
        f.render_widget(
            Block::default()
                .borders(Borders::ALL)
                .title(format!(" {} ", d.title))
                .style(Style::default().bg(Color::DarkGray)),
            popup,
        );
        let mut lines = Vec::new();
        match d.kind.as_str() {
            "select" => {
                for (i, o) in d.options.iter().enumerate() {
                    let marker = if i == d.selected { "> " } else { "  " };
                    let style = if i == d.selected {
                        Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD)
                    } else {
                        Style::default()
                    };
                    lines.push(Line::from(Span::styled(format!("{}{}", marker, o), style)));
                }
            }
            "confirm" => lines.push(Line::from("y / n")),
            _ => lines.push(Line::from(d.input.clone())),
        }
        f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), popup);
    }
}
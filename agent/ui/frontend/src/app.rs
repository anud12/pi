//! Renderer state and immediate-mode drawing.

use ratatui::{
    layout::{Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, List, ListItem, Paragraph, Wrap},
    Frame,
};
use std::collections::HashMap;

use crate::markdown::render_md;
use crate::protocol::TranscriptEntry;

pub struct DialogState {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub options: Vec<String>,
    pub selected: usize,
    pub input: String,
}

pub struct CustomState {
    pub id: String,
    pub title: String,
    pub lines: Vec<String>,
}

pub struct App {
    pub transcript: Vec<TranscriptEntry>,
    pub scroll: usize,
    pub follow: bool,
    pub status: String,
    pub status_kind: String,
    pub widgets: Vec<(String, Vec<String>)>,
    pub header_lines: Vec<String>,
    pub footer_lines: Vec<String>,
    pub editor_lines: Vec<String>,
    pub editor_active: bool,
    pub editor_rect: Rect,
    pub dialog: Option<DialogState>,
    pub theme: HashMap<String, Color>,
    pub editor: String,
    pub custom: Option<CustomState>,
    pub last_custom_width: Option<usize>,
    pub should_exit: bool,
}

pub fn parse_color(s: &str) -> Option<Color> {
    let s = s.trim();
    if let Some(hex) = s.strip_prefix('#') {
        if hex.len() == 6 {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            return Some(Color::Rgb(r, g, b));
        }
    }
    None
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
            header_lines: Vec::new(),
            footer_lines: Vec::new(),
            editor_lines: Vec::new(),
            editor_active: false,
            editor_rect: Rect::default(),
            dialog: None,
            theme: HashMap::new(),
            editor: String::new(),
            custom: None,
            last_custom_width: None,
            should_exit: false,
        }
    }

    /// Resolve a semantic token to a color, falling back to a default.
    fn token(&self, name: &str, fallback: Color) -> Color {
        self.theme.get(name).copied().unwrap_or(fallback)
    }

    fn themed_role_style(&self, role: &str) -> Style {
        let token = match role {
            "user" => "userMessage",
            "assistant" => "assistantMessage",
            "tool" => "toolOutput",
            "error" => "error",
            _ => "muted",
        };
        let fallback = match role {
            "user" => Color::Cyan,
            "assistant" => Color::White,
            "tool" => Color::DarkGray,
            "error" => Color::Red,
            _ => Color::Gray,
        };
        Style::default().fg(self.token(token, fallback))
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
        let header_h = self.header_lines.len() as u16;
        let footer_h = self.footer_lines.len() as u16;
        let chunks = Layout::default()
            .direction(Direction::Vertical)
            .constraints([
                Constraint::Length(header_h),
                Constraint::Min(3),
                Constraint::Length(if self.status.is_empty() { 0 } else { 1 }),
                Constraint::Length(self.widget_lines_len() as u16),
                Constraint::Length(1),
                Constraint::Length(1),
                Constraint::Length(footer_h),
            ])
            .split(area);

        self.draw_lines(f, chunks[0], &self.header_lines, Color::Blue);
        self.draw_transcript(f, chunks[1]);
        if !self.status.is_empty() {
            f.render_widget(
                Paragraph::new(Line::from(Span::styled(
                    format!(" {} ", self.status),
                    self.status_style(),
                )))
                .style(Style::default().bg(Color::DarkGray)),
                chunks[2],
            );
        }
        self.draw_widgets(f, chunks[3]);
        f.render_widget(
            Paragraph::new(Line::from(Span::styled(
                " pi ",
                Style::default().fg(Color::Black).bg(Color::Cyan),
            )))
            .style(Style::default().bg(Color::DarkGray)),
            chunks[4],
        );
        self.editor_rect = chunks[5];
        // Editor region: custom component lines when active, else the default prompt.
        if self.editor_active && !self.editor_lines.is_empty() {
            let lines: Vec<Line> = self
                .editor_lines
                .iter()
                .map(|l| Line::from(Span::raw(l.replace('\u{1}', ""))))
                .collect();
            f.render_widget(Paragraph::new(lines), chunks[5]);
        } else {
            f.render_widget(
                Paragraph::new(Line::from(vec![
                    Span::styled("> ", Style::default().fg(Color::Cyan)),
                    Span::raw(self.editor.clone()),
                ])),
                chunks[5],
            );
        }
        self.draw_lines(f, chunks[6], &self.footer_lines, Color::DarkGray);

        if let Some(c) = &self.custom {
            self.draw_custom(f, area, c);
        }
        if self.dialog.is_some() {
            self.draw_dialog(f, area);
        }
    }

    fn draw_custom(&self, f: &mut Frame, area: Rect, c: &CustomState) {
        let block = Block::default()
            .borders(Borders::ALL)
            .title(format!(" {} ", c.title))
            .style(Style::default().bg(Color::DarkGray));
        let inner = block.inner(area);
        f.render_widget(block, area);
        let lines: Vec<Line> = c
            .lines
            .iter()
            .map(|l| Line::from(Span::raw(l.clone())))
            .collect();
        f.render_widget(Paragraph::new(lines).wrap(Wrap { trim: false }), inner);
    }

    /// Render a block of plain lines in a region with a given accent color.
    fn draw_lines(&self, f: &mut Frame, area: Rect, lines: &[String], accent: Color) {
        if area.height == 0 {
            return;
        }
        let widgets: Vec<Paragraph> = lines
            .iter()
            .enumerate()
            .filter(|(i, _)| *i < area.height as usize)
            .map(|(_, l)| {
                Paragraph::new(Line::from(Span::styled(l.clone(), Style::default().fg(accent))))
            })
            .collect();
        for (i, w) in widgets.into_iter().enumerate() {
            f.render_widget(w, Rect::new(area.x, area.y + i as u16, area.width, 1));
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
                let style = self.themed_role_style(&e.role);
                let head = format!("[{}]", e.role);
                let mut lines = vec![Line::from(Span::styled(head, style.add_modifier(Modifier::BOLD)))];
                lines.extend(render_md(&e.text, style));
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
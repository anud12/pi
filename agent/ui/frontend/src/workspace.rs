//! Structured workspace. No arbitrary terminal sequences from the host are executed here.
use crate::workspace_transcript::TranscriptCache;
use crossterm::{
    cursor::Show,
    event::{
        self, DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture,
        Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseEventKind,
    },
    execute,
    terminal::{self, EnterAlternateScreen, LeaveAlternateScreen},
};
use ratatui::{
    backend::{Backend, CrosstermBackend, TestBackend},
    layout::{Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{
        Block, Borders, Clear, Paragraph, Scrollbar, ScrollbarOrientation, ScrollbarState, Wrap,
    },
    Frame, Terminal,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{hash_map::DefaultHasher, BTreeMap, HashMap},
    fs::{File, OpenOptions},
    hash::{Hash, Hasher},
    io::{self, BufRead, BufReader, Write},
    net::TcpStream,
    sync::mpsc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

#[derive(Clone, Debug, Default, Deserialize)]
struct CellSpan {
    text: String,
    fg: Option<String>,
    bg: Option<String>,
    #[serde(default)]
    bold: bool,
    #[serde(default)]
    italic: bool,
    #[serde(default)]
    underline: bool,
    #[serde(default)]
    reverse: bool,
}
type Rows = Vec<Vec<CellSpan>>;
#[derive(Clone, Debug, Default, Deserialize)]
struct Surface {
    id: String,
    slot: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    float: bool,
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    passive: bool,
    width: Option<u16>,
    height: Option<u16>,
    anchor: Option<String>,
    x: Option<u16>,
    y: Option<u16>,
    #[serde(default)]
    offset_x: i16,
    #[serde(default)]
    offset_y: i16,
    #[serde(default)]
    rows: Rows,
    cursor: Option<[u16; 2]>,
}
#[derive(Debug, Deserialize)]
struct Entry {
    id: String,
    role: String,
    text: String,
}
#[derive(Clone, Debug, Deserialize)]
struct Command {
    name: String,
    #[serde(default)]
    description: String,
}
#[derive(Debug, Deserialize)]
struct Choice {
    label: String,
    description: String,
    text: String,
    cursor: usize,
}
#[derive(Debug, Deserialize)]
struct Dialog {
    id: String,
    title: String,
    kind: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    options: Vec<String>,
    #[serde(default)]
    placeholder: String,
    #[serde(default)]
    prefill: String,
    deadline_ms: Option<u64>,
    #[serde(skip)]
    selection: usize,
    #[serde(skip)]
    editor: Editor,
}
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Message {
    Entry { entry: Entry },
    Reset { entries: Vec<Entry> },
    Commands { commands: Vec<Command> },
    Completions { id: u64, choices: Vec<Choice> },
    Context { lines: Vec<String> },
    Status { key: String, text: Option<String> },
    Notice { text: String },
    Draft { text: String },
    Title { title: String },
    ExpandTools { expanded: bool },
    Surface { surface: Surface },
    RemoveSurface { id: String },
    Dialog { dialog: Dialog },
    Dismiss { id: String },
    Raise { id: String },
    Blur { id: String },
    KeyResult { id: u64, consumed: bool },
    Quit,
    // Rejected in live mode; deterministic input for the integration test harness only.
    TestKey { key: String },
    Snapshot,
}

fn text(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect()
}
fn line(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).collect()
}
fn bordered(title: impl Into<String>) -> Block<'static> {
    Block::default().borders(Borders::ALL).title(title.into())
}

fn surface_block(surface: &Surface, area: Rect) -> Block<'static> {
    if surface.slot != "custom" {
        return bordered(format!(" {} ", line(&surface.title)));
    }
    let title = match line(&surface.title).as_str() {
        "" | "Extension" => " Extension UI ".into(),
        title => format!(" Extension UI · {title} "),
    };
    let note = " Driven by ctx.ui.custom() ";
    let note = if area.width as usize >= note.len() + 2 {
        note
    } else {
        " custom() "
    };
    bordered(title).title_bottom(Line::styled(note, Style::default().fg(Color::Gray)))
}

#[derive(Default, Debug)]
struct Editor {
    text: String,
    cursor: usize,
}
impl Editor {
    fn set(&mut self, value: String) {
        self.text = value;
        self.cursor = self.text.len();
    }
    fn insert(&mut self, value: &str) {
        self.text.insert_str(self.cursor, value);
        self.cursor += value.len();
    }
    fn prev(&self) -> usize {
        self.text[..self.cursor]
            .grapheme_indices(true)
            .next_back()
            .map(|(i, _)| i)
            .unwrap_or(0)
    }
    fn next(&self) -> usize {
        self.cursor
            + self.text[self.cursor..]
                .graphemes(true)
                .next()
                .map(str::len)
                .unwrap_or(0)
    }
    fn edit(&mut self, key: KeyEvent, multiline: bool) {
        match key.code {
            KeyCode::Left => self.cursor = self.prev(),
            KeyCode::Right => self.cursor = self.next(),
            KeyCode::Home => {
                self.cursor = self.text[..self.cursor].rfind('\n').map_or(0, |i| i + 1)
            }
            KeyCode::End => {
                self.cursor += self.text[self.cursor..]
                    .find('\n')
                    .unwrap_or(self.text.len() - self.cursor)
            }
            KeyCode::Backspace => {
                let prev = self.prev();
                self.text.drain(prev..self.cursor);
                self.cursor = prev;
            }
            KeyCode::Delete => {
                self.text.drain(self.cursor..self.next());
            }
            KeyCode::Enter if multiline && key.modifiers.contains(KeyModifiers::SHIFT) => {
                self.insert("\n")
            }
            KeyCode::Char('j') if multiline && key.modifiers.contains(KeyModifiers::CONTROL) => {
                self.insert("\n")
            }
            KeyCode::Char(c)
                if !key.modifiers.intersects(
                    KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER,
                ) =>
            {
                self.insert(c.encode_utf8(&mut [0; 4]))
            }
            _ => {}
        }
    }
}

#[derive(Default)]
struct App {
    entries: Vec<Entry>,
    commands: Vec<Command>,
    context: Vec<String>,
    status: BTreeMap<String, String>,
    notice: String,
    surfaces: Vec<Surface>,
    dialogs: Vec<Dialog>,
    focus: Vec<String>,
    geometry: BTreeMap<String, Rect>,
    editor: Editor,
    history: Vec<String>,
    history_pos: Option<usize>,
    saved_draft: String,
    next_key: u64,
    shortcuts: BTreeMap<u64, KeyEvent>,
    expanded: bool,
    completion: usize,
    completion_id: u64,
    completion_pending: Option<u64>,
    choices: Vec<Choice>,
    side: bool,
    frame_view: bool,
    scroll_back: usize,
}
impl App {
    fn put_surface(&mut self, surface: Surface) {
        if let Some(old) = self.surfaces.iter_mut().find(|old| old.id == surface.id) {
            *old = surface;
        } else {
            if matches!(surface.slot.as_str(), "custom" | "picker") && !surface.passive {
                self.focus.push(surface.id.clone());
            }
            self.surfaces.push(surface);
        }
    }
    fn remove(&mut self, id: &str) {
        self.surfaces.retain(|s| s.id != id);
        self.dialogs.retain(|d| d.id != id);
        self.focus.retain(|f| f != id);
    }
    fn active(&self) -> Option<String> {
        self.focus
            .iter()
            .rev()
            .find(|id| !self.surfaces.iter().any(|s| &s.id == *id && s.hidden))
            .cloned()
    }
    fn completions(&self) -> Vec<&Command> {
        let Some(prefix) = self
            .editor
            .text
            .strip_prefix('/')
            .filter(|p| !p.contains(char::is_whitespace))
        else {
            return vec![];
        };
        self.commands
            .iter()
            .filter(|c| c.name.starts_with(prefix))
            .take(8)
            .collect()
    }
    fn history(&mut self, up: bool) {
        if self.history.is_empty() {
            return;
        }
        let next = match (up, self.history_pos) {
            (true, None) => {
                self.saved_draft.clone_from(&self.editor.text);
                Some(self.history.len() - 1)
            }
            (true, Some(i)) => Some(i.saturating_sub(1)),
            (false, Some(i)) if i + 1 < self.history.len() => Some(i + 1),
            (false, Some(_)) => {
                self.editor.set(self.saved_draft.clone());
                None
            }
            _ => None,
        };
        if let Some(i) = next {
            self.editor.set(self.history[i].clone());
        }
        self.history_pos = next;
    }
}

fn style(span: &CellSpan) -> Style {
    let mut style = Style::default();
    if let Some(c) = span.fg.as_deref().and_then(color) {
        style = style.fg(c);
    }
    if let Some(c) = span.bg.as_deref().and_then(color) {
        style = style.bg(c);
    }
    for (enabled, modifier) in [
        (span.bold, Modifier::BOLD),
        (span.italic, Modifier::ITALIC),
        (span.underline, Modifier::UNDERLINED),
        (span.reverse, Modifier::REVERSED),
    ] {
        if enabled {
            style = style.add_modifier(modifier);
        }
    }
    style
}
fn color(code: &str) -> Option<Color> {
    code.strip_prefix('#')
        .and_then(|hex| u32::from_str_radix(hex, 16).ok())
        .map(|n| Color::Rgb((n >> 16) as u8, (n >> 8) as u8, n as u8))
        .or_else(|| code.parse().ok().map(Color::Indexed))
}
fn paint(f: &mut Frame, surface: &Surface, area: Rect, focused: bool) {
    let rows: Vec<Line> = surface
        .rows
        .iter()
        .take(area.height.into())
        .map(|row| {
            Line::from(
                row.iter()
                    .map(|part| Span::styled(line(&part.text), style(part)))
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    f.render_widget(Paragraph::new(rows), area);
    if focused {
        if let Some([row, col]) = surface
            .cursor
            .filter(|[row, col]| *row < area.height && *col < area.width)
        {
            f.set_cursor_position((area.x + col, area.y + row));
        }
    }
}
fn float_rect(s: &Surface, area: Rect) -> Rect {
    let w = s
        .width
        .unwrap_or(area.width.saturating_mul(4) / 5)
        .max(4)
        .min(area.width);
    let h = s
        .height
        .unwrap_or((s.rows.len() as u16).saturating_add(2).max(5))
        .min(area.height);
    let horizontal = area.width.saturating_sub(w);
    let vertical = area.height.saturating_sub(h);
    let anchor = s.anchor.as_deref().unwrap_or("center");
    let x = if anchor.contains("left") {
        0
    } else if anchor.contains("right") {
        horizontal
    } else {
        horizontal / 2
    };
    let y = if anchor.contains("top") {
        0
    } else if anchor.contains("bottom") {
        vertical
    } else {
        vertical / 2
    };
    Rect::new(
        area.x
            + s.x
                .unwrap_or(x)
                .saturating_add_signed(s.offset_x)
                .min(horizontal),
        area.y
            + s.y
                .unwrap_or(y)
                .saturating_add_signed(s.offset_y)
                .min(vertical),
        w,
        h,
    )
}
fn render_editor(f: &mut Frame, editor: &Editor, area: Rect, focused: bool, placeholder: &str) {
    if area.is_empty() {
        return;
    }
    let width = area.width as usize;
    let (mut row, mut col) = (0usize, 0usize);
    let mut cursor = (0usize, 0usize);
    let mut lines = vec![String::new()];
    for (i, glyph) in editor.text.grapheme_indices(true) {
        let glyph_width = UnicodeWidthStr::width(glyph);
        if glyph != "\n" && col > 0 && col + glyph_width > width {
            lines.push(String::new());
            row += 1;
            col = 0;
        }
        if i == editor.cursor {
            cursor = (row, col);
        }
        if glyph == "\n" {
            lines.push(String::new());
            row += 1;
            col = 0;
        } else {
            lines[row].push_str(&line(glyph));
            col += glyph_width;
        }
    }
    if editor.cursor == editor.text.len() {
        cursor = (
            row + usize::from(col >= width),
            if col >= width { 0 } else { col },
        );
    }
    let top = (cursor.0 + 1).saturating_sub(area.height as usize);
    if editor.text.is_empty() && !placeholder.is_empty() {
        f.render_widget(
            Paragraph::new(line(placeholder)).style(Style::default().fg(Color::DarkGray)),
            area,
        );
    } else {
        f.render_widget(
            Paragraph::new(
                lines
                    .into_iter()
                    .skip(top)
                    .map(Line::from)
                    .collect::<Vec<_>>(),
            ),
            area,
        );
    }
    if focused {
        f.set_cursor_position((
            area.x + (cursor.1.min(width - 1) as u16),
            area.y + (cursor.0 - top) as u16,
        ));
    }
}
fn draw(f: &mut Frame, app: &App, cache: &mut TranscriptCache) -> (BTreeMap<String, Rect>, usize) {
    let area = f.area();
    let mut measured = BTreeMap::new();
    let active = app.active();
    let visible = |slot: &'static str| {
        app.surfaces
            .iter()
            .filter(move |s| s.slot == slot && !s.hidden)
    };
    let region_height = |slot| {
        visible(slot)
            .map(|s| s.rows.len().clamp(1, 4) as u16)
            .sum::<u16>()
            .min(6)
    };
    let compose = app
        .surfaces
        .iter()
        .rev()
        .find(|s| !s.hidden && ((s.slot == "custom" && !s.float) || s.slot == "editor"));
    let comps = if compose.is_none() && active.is_none() {
        if app.choices.is_empty() {
            app.completions()
                .iter()
                .map(|c| format!(" /{}  {}", line(&c.name), line(&c.description)))
                .collect::<Vec<_>>()
        } else {
            app.choices
                .iter()
                .map(|c| format!(" {}  {}", line(&c.label), line(&c.description)))
                .collect()
        }
    } else {
        vec![]
    };
    let editor_height = if let Some(s) = compose {
        (s.rows.len() as u16).clamp(3, (area.height / 2).max(3))
    } else {
        // Match the native renderer: a trailing newline already creates an empty editable row.
        (app.editor.text.split('\n').take(8).count() as u16 + 2).clamp(3, 10)
    };
    let parts = Layout::vertical([
        Constraint::Length(region_height("header")),
        Constraint::Min(2),
        Constraint::Length(region_height("above")),
        Constraint::Length(comps.len() as u16),
        Constraint::Length(editor_height + 2),
        Constraint::Length(region_height("below")),
        Constraint::Length(region_height("footer").max(1)),
        Constraint::Length(1),
    ])
    .split(area);
    let main = Layout::horizontal([
        Constraint::Min(1),
        Constraint::Length(if app.side && area.width >= 70 {
            (area.width / 3).min(37)
        } else {
            0
        }),
    ])
    .split(parts[1]);
    let transcript = bordered(" Transcript · PgUp/PgDn ");
    let transcript_inner = transcript.inner(main[0]);
    f.render_widget(transcript, main[0]);
    let entry_surfaces: HashMap<_, _> = app
        .surfaces
        .iter()
        .filter_map(|s| {
            if s.slot != "entry" || s.hidden {
                return None;
            }
            let entry_id = s.id.strip_prefix("entry:")?;
            measured.insert(s.id.clone(), transcript_inner);
            Some((entry_id, s))
        })
        .collect();
    let (rows, max_scroll) = cache.viewport(
        transcript_inner.width,
        transcript_inner.height,
        app.scroll_back,
        app.entries.len(),
        |index| render_entry(&app.entries[index], &entry_surfaces, app.expanded),
    );
    f.render_widget(Paragraph::new(rows), transcript_inner);
    draw_transcript_scrollbar(f, main[0], transcript_inner, max_scroll, app.scroll_back);
    f.render_widget(
        Paragraph::new(
            app.context
                .iter()
                .map(|s| Line::from(line(s)))
                .collect::<Vec<_>>(),
        )
        .wrap(Wrap { trim: true })
        .block(bordered(" Session · F2 ")),
        main[1],
    );
    for (slot, part) in [
        ("header", parts[0]),
        ("above", parts[2]),
        ("below", parts[5]),
        ("footer", parts[6]),
    ] {
        let mut y = part.y;
        for s in visible(slot) {
            let h = part
                .bottom()
                .saturating_sub(y)
                .min(s.rows.len().clamp(1, 4) as u16);
            let rect = Rect::new(part.x, y, part.width, h);
            measured.insert(s.id.clone(), rect);
            paint(f, s, rect, false);
            y += h;
        }
    }
    if visible("footer").next().is_none() {
        f.render_widget(
            Paragraph::new(
                app.status
                    .values()
                    .map(|s| line(s))
                    .collect::<Vec<_>>()
                    .join(" · "),
            ),
            parts[6],
        );
    }
    f.render_widget(
        Paragraph::new(line(if app.notice.is_empty() {
            "F2 session pane · Shift+Enter newline · Ctrl+D quit"
        } else {
            &app.notice
        })),
        parts[7],
    );
    f.render_widget(
        Paragraph::new(
            comps
                .iter()
                .enumerate()
                .map(|(i, c)| {
                    Line::styled(
                        c.clone(),
                        if i == app.completion {
                            Style::default().fg(Color::Cyan)
                        } else {
                            Style::default()
                        },
                    )
                })
                .collect::<Vec<_>>(),
        ),
        parts[3],
    );
    let block = match compose {
        Some(surface) if surface.slot == "custom" => surface_block(surface, parts[4]),
        _ => bordered(" Prompt "),
    };
    let inner = block.inner(parts[4]);
    f.render_widget(block, parts[4]);
    if let Some(s) = compose {
        measured.insert(s.id.clone(), inner);
        paint(
            f,
            s,
            inner,
            active.as_deref() == Some(&s.id) || (active.is_none() && s.slot == "editor"),
        );
    } else {
        render_editor(
            f,
            &app.editor,
            inner,
            active.is_none(),
            "Type a prompt, or / for commands",
        );
    }
    // One z-order for extension float surfaces and native modal dialogs.
    for s in app
        .surfaces
        .iter()
        .filter(|s| s.float && s.passive && !s.hidden)
    {
        let rect = draw_float(f, s, area, false);
        measured.insert(s.id.clone(), rect);
    }
    for id in &app.focus {
        if let Some(s) = app
            .surfaces
            .iter()
            .find(|s| &s.id == id && s.float && !s.hidden)
        {
            let rect = draw_float(f, s, area, active.as_ref() == Some(id));
            measured.insert(s.id.clone(), rect);
        }
        if let Some(d) = app.dialogs.iter().find(|d| &d.id == id) {
            draw_dialog(f, d, area, active.as_ref() == Some(id));
        }
    }
    if app.frame_view {
        draw_frame_view(f, transcript_inner, main[1], max_scroll, app.scroll_back);
    }
    (measured, max_scroll)
}

fn draw_frame_view(
    f: &mut Frame,
    transcript: Rect,
    sidebar: Rect,
    max_scroll: usize,
    scroll_back: usize,
) {
    if sidebar.width < 18 || sidebar.height < 6 || transcript.is_empty() {
        return;
    }
    // Fingerprint the actual text cells after compositing, excluding the diagnostic itself.
    let mut digest = DefaultHasher::new();
    let buffer = f.buffer_mut();
    for y in transcript.y..transcript.bottom() {
        for x in transcript.x..transcript.right() {
            buffer[(x, y)].symbol().hash(&mut digest);
        }
    }
    let fingerprint = digest.finish() as u32;
    let badge = format!("F{} T{fingerprint:08x}", f.count());
    let panel = Rect::new(sidebar.x + 1, sidebar.bottom() - 3, sidebar.width - 2, 2);
    f.render_widget(Clear, panel);
    f.render_widget(
        Paragraph::new(vec![
            Line::from(badge),
            Line::from(format!("Back {}/{max_scroll}", scroll_back.min(max_scroll))),
        ])
        .style(Style::default().fg(Color::Cyan)),
        panel,
    );
}

fn draw_transcript_scrollbar(
    f: &mut Frame,
    pane: Rect,
    viewport: Rect,
    max_scroll: usize,
    scroll_back: usize,
) {
    if max_scroll == 0 || viewport.height == 0 || viewport.width == 0 {
        return;
    }
    // Replace the right border only between its corners. The scrollbar never changes wrap width.
    let track = Rect::new(pane.right() - 1, viewport.y, 1, viewport.height);
    let mut state = ScrollbarState::new(max_scroll + 1)
        .position(max_scroll.saturating_sub(scroll_back))
        .viewport_content_length(viewport.height.into());
    let bar = Scrollbar::new(ScrollbarOrientation::VerticalRight)
        .begin_symbol(None)
        .end_symbol(None)
        .track_symbol(Some("│"))
        .thumb_symbol("█")
        .thumb_style(Style::default().fg(Color::Cyan));
    f.render_stateful_widget(bar, track, &mut state);
}

fn render_entry(
    entry: &Entry,
    surfaces: &HashMap<&str, &Surface>,
    expanded: bool,
) -> Vec<Line<'static>> {
    let mut lines = vec![Line::styled(
        format!("[{}]", line(&entry.role)),
        Style::default().fg(Color::Cyan),
    )];
    if let Some(surface) = surfaces.get(entry.id.as_str()) {
        lines.extend(surface.rows.iter().map(|row| {
            Line::from(
                row.iter()
                    .map(|part| Span::styled(line(&part.text), style(part)))
                    .collect::<Vec<_>>(),
            )
        }));
    } else {
        let mut body = crate::markdown::render_md(&text(&entry.text), Style::default());
        if entry.role == "tool" && !expanded && body.len() > 5 {
            body.truncate(5);
            body.push(Line::styled(
                "… Ctrl+O to expand",
                Style::default().fg(Color::DarkGray),
            ));
        }
        lines.extend(body);
    }
    lines
}

fn draw_float(f: &mut Frame, s: &Surface, area: Rect, active: bool) -> Rect {
    let bounds = float_rect(s, area);
    let block = surface_block(s, bounds);
    let inner = block.inner(bounds);
    f.render_widget(Clear, bounds);
    f.render_widget(block, bounds);
    paint(f, s, inner, active);
    inner
}
fn draw_dialog(f: &mut Frame, d: &Dialog, area: Rect, focused: bool) {
    let h = match d.kind.as_str() {
        "select" => (d.options.len().min(14) + 2) as u16,
        "confirm" => 6,
        "editor" => 12,
        _ => 5,
    };
    let popup = float_rect(
        &Surface {
            width: Some(64),
            height: Some(h),
            ..Default::default()
        },
        area,
    );
    let countdown = d
        .deadline_ms
        .map(|deadline| {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            format!(" · {}s", deadline.saturating_sub(now).div_ceil(1000))
        })
        .unwrap_or_default();
    let block = bordered(format!(" {}{} ", line(&d.title), countdown));
    let inner = block.inner(popup);
    f.render_widget(Clear, popup);
    f.render_widget(block, popup);
    match d.kind.as_str() {
        "select" => {
            let top = d
                .selection
                .saturating_add(1)
                .saturating_sub(inner.height as usize);
            let rows = d
                .options
                .iter()
                .enumerate()
                .skip(top)
                .map(|(i, s)| {
                    Line::styled(
                        format!("{} {}", if i == d.selection { "›" } else { " " }, line(s)),
                        if i == d.selection {
                            Style::default().fg(Color::Cyan)
                        } else {
                            Style::default()
                        },
                    )
                })
                .collect::<Vec<_>>();
            f.render_widget(Paragraph::new(rows), inner);
        }
        "confirm" => {
            f.render_widget(
                Paragraph::new(format!("{}\n\n[y] Yes   [n] No", text(&d.message)))
                    .wrap(Wrap { trim: true }),
                inner,
            );
        }
        _ => render_editor(f, &d.editor, inner, focused, &d.placeholder),
    }
}

fn key_name(code: KeyCode) -> String {
    match code {
        KeyCode::Char(c) => c.to_string(),
        KeyCode::F(n) => format!("f{n}"),
        KeyCode::Esc => "escape".into(),
        KeyCode::BackTab => "tab".into(),
        code => format!("{code:?}").to_ascii_lowercase(),
    }
}
fn key_data(key: KeyEvent) -> Value {
    let m = key.modifiers;
    json!({"key": key_name(key.code), "character": matches!(key.code, KeyCode::Char(_)), "ctrl": m.contains(KeyModifiers::CONTROL), "alt": m.contains(KeyModifiers::ALT), "shift": m.contains(KeyModifiers::SHIFT) || key.code == KeyCode::BackTab, "super": m.contains(KeyModifiers::SUPER), "kind": format!("{:?}", key.kind).to_ascii_lowercase()})
}
fn input(
    app: &mut App,
    ev: Event,
    out: &mut TcpStream,
    bypass_shortcuts: bool,
) -> io::Result<bool> {
    let focus = app.active();
    if let Event::Key(k) = ev {
        if k.code == KeyCode::Char('d')
            && k.modifiers.contains(KeyModifiers::CONTROL)
            && app.editor.text.is_empty()
            && focus.is_none()
            && !app.surfaces.iter().any(|s| s.slot == "editor" && !s.hidden)
            && k.kind == KeyEventKind::Press
        {
            return Ok(true);
        }
    }
    if let Some(id) = focus {
        if let Some(dialog) = app.dialogs.iter_mut().find(|d| d.id == id) {
            if let Event::Paste(value) = ev {
                if matches!(dialog.kind.as_str(), "input" | "editor") {
                    dialog.editor.insert(&if dialog.kind == "input" {
                        line(&value)
                    } else {
                        text(&value)
                    });
                }
            } else if let Event::Key(k) = ev {
                if k.kind == KeyEventKind::Release {
                    return Ok(false);
                }
                let mut result = None;
                match (dialog.kind.as_str(), k.code) {
                    (_, KeyCode::Esc) => result = Some(json!({"cancelled":true})),
                    (_, KeyCode::Char('c')) if k.modifiers.contains(KeyModifiers::CONTROL) => {
                        result = Some(json!({"cancelled":true}));
                    }
                    ("select", KeyCode::Up) => {
                        dialog.selection = dialog.selection.saturating_sub(1)
                    }
                    ("select", KeyCode::Down) => {
                        dialog.selection =
                            (dialog.selection + 1).min(dialog.options.len().saturating_sub(1))
                    }
                    ("select", KeyCode::Enter) => {
                        if let Some(value) = dialog.options.get(dialog.selection) {
                            result = Some(json!({"value":value,"index":dialog.selection}));
                        }
                    }
                    ("confirm", KeyCode::Char('y') | KeyCode::Char('Y')) => {
                        result = Some(json!({"confirmed":true}))
                    }
                    ("confirm", KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Enter) => {
                        result = Some(json!({"confirmed":false}))
                    }
                    ("input" | "editor", KeyCode::Enter)
                        if !k.modifiers.contains(KeyModifiers::SHIFT) =>
                    {
                        result = Some(json!({"value":dialog.editor.text}))
                    }
                    ("input" | "editor", _) => dialog.editor.edit(k, dialog.kind == "editor"),
                    _ => {}
                }
                if let Some(result) = result {
                    app.remove(&id);
                    send(
                        out,
                        json!({"type":"dialog_result", "id":id, "result":result}),
                    )?;
                }
            }
            return Ok(false);
        }
        component_input(out, app, &id, ev)?;
        return Ok(false);
    }
    if let Event::Key(k) = ev {
        if k.kind != KeyEventKind::Release {
            match k.code {
                KeyCode::F(2) => {
                    app.side = !app.side;
                    return Ok(false);
                }
                KeyCode::PageUp => {
                    app.scroll_back = app.scroll_back.saturating_add(12);
                    return Ok(false);
                }
                KeyCode::PageDown => {
                    app.scroll_back = app.scroll_back.saturating_sub(12);
                    return Ok(false);
                }
                _ => {}
            }
        }
    }
    if let Some(id) = app
        .surfaces
        .iter()
        .find(|s| s.slot == "editor" && !s.hidden)
        .map(|s| s.id.clone())
    {
        component_input(out, app, &id, ev)?;
        return Ok(false);
    }
    if let Event::Key(k) = ev {
        if !bypass_shortcuts
            && k.kind != KeyEventKind::Release
            && k.modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
        {
            app.next_key += 1;
            if app.shortcuts.len() >= 128 {
                return Ok(false);
            }
            app.shortcuts.insert(app.next_key, k);
            send(
                out,
                json!({"type":"shortcut", "id":app.next_key, "data":key_data(k)}),
            )?;
            return Ok(false);
        }
    }
    let mut changed = false;
    match ev {
        Event::Paste(s) => {
            app.editor.insert(&text(&s));
            changed = true;
        }
        Event::Mouse(m) => match m.kind {
            MouseEventKind::ScrollUp => app.scroll_back = app.scroll_back.saturating_add(3),
            MouseEventKind::ScrollDown => app.scroll_back = app.scroll_back.saturating_sub(3),
            _ => {}
        },
        Event::Key(k) if k.kind != KeyEventKind::Release => {
            let matches = if app.choices.is_empty() {
                app.completions().len()
            } else {
                app.choices.len()
            };
            match k.code {
                KeyCode::Esc if !app.choices.is_empty() || app.completion_pending.is_some() => {
                    app.choices.clear();
                    app.completion_pending = None;
                    app.completion = 0;
                }
                KeyCode::Esc => send(out, json!({"type":"interrupt"}))?,
                KeyCode::Tab if !app.choices.is_empty() => {
                    if let Some(choice) = app.choices.get(app.completion) {
                        app.editor.set(choice.text.clone());
                        let mut width = 0;
                        app.editor.cursor = app
                            .editor
                            .text
                            .char_indices()
                            .find_map(|(i, c)| {
                                if width >= choice.cursor {
                                    Some(i)
                                } else {
                                    width += c.len_utf16();
                                    None
                                }
                            })
                            .unwrap_or(app.editor.text.len());
                        changed = true;
                    }
                }
                KeyCode::Tab if matches > 0 => {
                    if let Some(name) = app
                        .completions()
                        .get(app.completion)
                        .map(|c| c.name.clone())
                    {
                        app.editor.set(format!("/{name} "));
                        changed = true;
                    }
                }
                KeyCode::Tab => {
                    app.completion_id += 1;
                    app.completion_pending = Some(app.completion_id);
                    send(
                        out,
                        json!({"type":"complete", "id":app.completion_id,"text":app.editor.text,"cursor":app.editor.text[..app.editor.cursor].encode_utf16().count()}),
                    )?;
                }
                KeyCode::Up if matches > 0 => app.completion = app.completion.saturating_sub(1),
                KeyCode::Down if matches > 0 => {
                    app.completion = (app.completion + 1).min(matches - 1)
                }
                KeyCode::Up | KeyCode::Down => {
                    app.history(k.code == KeyCode::Up);
                    changed = true;
                }
                KeyCode::Enter if !k.modifiers.contains(KeyModifiers::SHIFT) => {
                    if !app.editor.text.trim().is_empty() {
                        let content = std::mem::take(&mut app.editor.text);
                        app.editor.cursor = 0;
                        app.history.push(content.clone());
                        app.history_pos = None;
                        send(
                            out,
                            json!({"type":"submit", "text":content,"follow_up":k.modifiers.contains(KeyModifiers::ALT)}),
                        )?;
                        changed = true;
                    }
                }
                _ => {
                    app.editor.edit(k, true);
                    app.completion = 0;
                    changed = true;
                }
            }
        }
        _ => {}
    }
    if changed {
        app.choices.clear();
        app.completion_pending = None;
        app.completion = 0;
        send(out, json!({"type":"draft_changed", "text":app.editor.text}))?;
    }
    Ok(false)
}
fn component_input(out: &mut TcpStream, app: &App, id: &str, ev: Event) -> io::Result<()> {
    let data = match ev {
        Event::Key(k) => key_data(k),
        Event::Paste(paste) => json!({"paste":paste}),
        Event::Mouse(m) => {
            let Some(rect) = app
                .geometry
                .get(id)
                .filter(|r| r.contains((m.column, m.row).into()))
            else {
                return Ok(());
            };
            json!({"mouse":format!("{:?}", m.kind), "col":m.column-rect.x,"row":m.row-rect.y,"ctrl":m.modifiers.contains(KeyModifiers::CONTROL),"shift":m.modifiers.contains(KeyModifiers::SHIFT),"alt":m.modifiers.contains(KeyModifiers::ALT)})
        }
        _ => return Ok(()),
    };
    send(out, json!({"type":"component_input", "id":id,"data":data}))
}

fn send(out: &mut TcpStream, value: Value) -> io::Result<()> {
    let mut frame = serde_json::to_vec(&value)?;
    frame.push(b'\n');
    out.write_all(&frame)
}
fn test_key(key: &str) -> KeyEvent {
    let (code, modifiers) = if let Some(c) = key.strip_prefix("ctrl+") {
        (
            KeyCode::Char(c.chars().next().unwrap_or(' ')),
            KeyModifiers::CONTROL,
        )
    } else if let Some(c) = key.strip_prefix("char:") {
        (
            KeyCode::Char(c.chars().next().unwrap_or(' ')),
            KeyModifiers::NONE,
        )
    } else {
        (
            match key {
                "enter" => KeyCode::Enter,
                "escape" => KeyCode::Esc,
                "up" => KeyCode::Up,
                "down" => KeyCode::Down,
                "tab" => KeyCode::Tab,
                _ => KeyCode::Null,
            },
            KeyModifiers::NONE,
        )
    };
    KeyEvent::new(code, modifiers)
}
fn trace_frame(log: &mut File, frame: &ratatui::CompletedFrame<'_>) -> io::Result<()> {
    let mut digest = DefaultHasher::new();
    // Record a fingerprint of rendered text, not the text itself or keystrokes.
    frame.area.hash(&mut digest);
    for cell in &frame.buffer.content {
        cell.symbol().hash(&mut digest);
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    writeln!(
        log,
        "{} frame={} size={}x{} text={:016x}",
        now.as_millis(),
        frame.count,
        frame.area.width,
        frame.area.height,
        digest.finish()
    )
}

fn run_loop<B: Backend>(
    terminal: &mut Terminal<B>,
    out: &mut TcpStream,
    rx: mpsc::Receiver<Message>,
    test: bool,
) -> io::Result<()> {
    let mut app = App {
        side: true,
        frame_view: std::env::var("PI_UI_FRAME_VIEW").as_deref() == Ok("1"),
        ..Default::default()
    };
    let mut trace = if test {
        None
    } else {
        std::env::var_os("PI_UI_FRAME_TRACE")
            .map(|path| OpenOptions::new().create(true).append(true).open(path))
            .transpose()?
    };
    let mut cache = TranscriptCache::default();
    let mut entry_indices = HashMap::new();
    let mut dirty = true;
    let mut last_size = None;
    let mut last_focus = None;
    let mut countdown_draw = Instant::now();
    'running: loop {
        if app.dialogs.iter().any(|d| d.deadline_ms.is_some())
            && countdown_draw.elapsed() >= Duration::from_millis(150)
        {
            dirty = true;
            countdown_draw = Instant::now();
        }
        if dirty {
            let size = terminal.size()?;
            let focused = app.active().or_else(|| {
                app.surfaces
                    .iter()
                    .find(|s| s.slot == "editor" && !s.hidden)
                    .map(|s| s.id.clone())
            });
            if focused != last_focus {
                send(out, json!({"type":"focus", "id":focused}))?;
                last_focus = focused;
            }
            if last_size != Some(size) {
                send(
                    out,
                    json!({"type":"size", "width":size.width, "height":size.height}),
                )?;
                last_size = Some(size);
            }
            let mut layout = (BTreeMap::new(), 0);
            let completed = terminal.draw(|f| {
                layout = draw(f, &app, &mut cache);
            })?;
            if let Some(log) = &mut trace {
                trace_frame(log, &completed)?;
            }
            let (geometry, max_scroll) = layout;
            app.scroll_back = app.scroll_back.min(max_scroll);
            for (id, rect) in &geometry {
                if app.geometry.get(id) != Some(rect) {
                    send(
                        out,
                        json!({"type":"bounds", "id":id,"col":rect.x,"row":rect.y,"width":rect.width,"height":rect.height}),
                    )?;
                }
            }
            app.geometry = geometry;
        }
        dirty = false;
        let wait = if !test && event::poll(Duration::ZERO)? {
            Duration::ZERO
        } else {
            Duration::from_millis(8)
        };
        match rx.recv_timeout(wait) {
            Ok(message) => {
                // Coalesce bursts (especially tool/assistant deltas) without giving the host
                // unlimited time ahead of keyboard input. Keep all messages in order.
                let batch_started = Instant::now();
                let rest = std::iter::from_fn(|| {
                    if batch_started.elapsed() >= Duration::from_millis(3) {
                        return None;
                    }
                    rx.try_recv().ok()
                });
                for message in std::iter::once(message).chain(rest).take(64) {
                    dirty = true;
                    match message {
                        Message::Quit => break 'running,
                        Message::Entry { entry } => {
                            if let Some(&index) = entry_indices.get(&entry.id) {
                                app.entries[index] = entry;
                                cache.invalidate(index);
                            } else {
                                entry_indices.insert(entry.id.clone(), app.entries.len());
                                app.entries.push(entry);
                            }
                        }
                        Message::Reset { entries } => {
                            entry_indices = entries
                                .iter()
                                .enumerate()
                                .map(|(index, entry)| (entry.id.clone(), index))
                                .collect();
                            app.entries = entries;
                            cache.clear();
                            app.scroll_back = 0;
                        }
                        Message::Completions { id, choices } => {
                            if app.completion_pending == Some(id) {
                                app.choices = choices;
                                app.completion_pending = None;
                                app.completion = 0;
                            }
                        }
                        Message::Context { lines } => app.context = lines,
                        Message::Commands { commands } => {
                            app.commands = commands;
                            app.completion = 0;
                        }
                        Message::Status { key, text } => {
                            if let Some(text) = text {
                                app.status.insert(key, text);
                            } else {
                                app.status.remove(&key);
                            }
                        }
                        Message::Notice { text } => app.notice = text,
                        Message::Draft { text } => {
                            app.editor.set(text);
                            app.choices.clear();
                            app.completion_pending = None;
                            app.completion = 0;
                        }
                        Message::ExpandTools { expanded } => {
                            if app.expanded != expanded {
                                app.expanded = expanded;
                                for (i, entry) in app.entries.iter().enumerate() {
                                    if entry.role == "tool" {
                                        cache.invalidate(i);
                                    }
                                }
                            }
                        }
                        Message::Title { title } => {
                            if !test {
                                execute!(io::stdout(), terminal::SetTitle(line(&title)))?;
                            }
                        }
                        Message::Surface { surface } => {
                            if let Some(i) = surface
                                .id
                                .strip_prefix("entry:")
                                .and_then(|id| entry_indices.get(id))
                            {
                                cache.invalidate(*i);
                            }
                            app.put_surface(surface);
                        }
                        Message::RemoveSurface { id } | Message::Dismiss { id } => {
                            if let Some(i) = id
                                .strip_prefix("entry:")
                                .and_then(|id| entry_indices.get(id))
                            {
                                cache.invalidate(*i);
                            }
                            app.remove(&id);
                        }
                        Message::Raise { id } => {
                            if app.surfaces.iter().any(|s| s.id == id) {
                                app.focus.retain(|f| f != &id);
                                app.focus.push(id);
                            }
                        }
                        Message::Blur { id } => app.focus.retain(|f| f != &id),
                        Message::Dialog { mut dialog } => {
                            dialog.editor.set(dialog.prefill.clone());
                            app.focus.push(dialog.id.clone());
                            app.dialogs.push(dialog);
                        }
                        Message::KeyResult { id, consumed } => {
                            if let Some(key) = app.shortcuts.remove(&id) {
                                if !consumed && input(&mut app, Event::Key(key), out, true)? {
                                    break 'running;
                                }
                            }
                        }
                        Message::TestKey { key } if test => {
                            if input(&mut app, Event::Key(test_key(&key)), out, false)? {
                                break 'running;
                            }
                        }
                        Message::Snapshot if test => {
                            // Render the state through Ratatui, not from an alternate text-only implementation.
                            let mut sample = Terminal::new(TestBackend::new(100, 36))?;
                            sample.draw(|f| {
                                draw(f, &app, &mut cache);
                            })?;
                            let buffer = sample.backend().buffer();
                            let rows = (0..36)
                                .map(|y| {
                                    (0..100)
                                        .map(|x| buffer[(x, y)].symbol())
                                        .collect::<String>()
                                        .trim_end()
                                        .to_owned()
                                })
                                .collect::<Vec<_>>();
                            send(
                                out,
                                json!({"type":"snapshot", "lines":rows, "active":app.active(), "focused":last_focus}),
                            )?;
                        }
                        _ => {}
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if !test {
            for _ in 0..32 {
                if !event::poll(Duration::ZERO)? {
                    break;
                }
                dirty = true;
                if input(&mut app, event::read()?, out, false)? {
                    break 'running;
                }
            }
        }
    }
    let _ = send(out, json!({"type":"exit"}));
    Ok(())
}

struct Restore;
impl Drop for Restore {
    fn drop(&mut self) {
        let _ = execute!(
            io::stdout(),
            DisableBracketedPaste,
            DisableMouseCapture,
            Show,
            LeaveAlternateScreen
        );
        let _ = terminal::disable_raw_mode();
    }
}
pub fn run(test: bool) -> io::Result<()> {
    let env = |name| {
        std::env::var(name).map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "start the workspace using workspace.ts",
            )
        })
    };
    let addr: std::net::SocketAddr = env("PI_WORKSPACE_ADDRESS")?
        .parse()
        .map_err(io::Error::other)?;
    if !addr.ip().is_loopback() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "workspace host must be loopback",
        ));
    }
    let mut out = TcpStream::connect_timeout(&addr, Duration::from_secs(5))?;
    out.set_nodelay(true)?;
    out.set_write_timeout(Some(Duration::from_secs(3)))?;
    send(
        &mut out,
        json!({"type":"ready", "version":1,"key":env("PI_WORKSPACE_KEY")?}),
    )?;
    let reader = out.try_clone()?;
    let (tx, rx) = mpsc::sync_channel(256);
    std::thread::spawn(move || {
        let mut reader = BufReader::new(reader);
        let mut frame = Vec::new();
        loop {
            use std::io::Read;
            frame.clear();
            let Ok(size) = reader
                .by_ref()
                .take(8 * 1024 * 1024 + 1)
                .read_until(b'\n', &mut frame)
            else {
                break;
            };
            if size == 0 || size > 8 * 1024 * 1024 || !frame.ends_with(b"\n") {
                break;
            }
            let Ok(message) = serde_json::from_slice::<Message>(&frame) else {
                break;
            };
            if tx.send(message).is_err() {
                break;
            }
        }
    });
    if test {
        return run_loop(
            &mut Terminal::new(TestBackend::new(100, 36))?,
            &mut out,
            rx,
            test,
        );
    }
    terminal::enable_raw_mode()?;
    let _restore = Restore;
    execute!(
        io::stdout(),
        EnterAlternateScreen,
        EnableMouseCapture,
        EnableBracketedPaste
    )?;
    run_loop(
        &mut Terminal::new(CrosstermBackend::new(io::stdout()))?,
        &mut out,
        rx,
        test,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_view_separates_redraw_count_from_transcript_changes() -> io::Result<()> {
        let mut terminal = Terminal::new(TestBackend::new(100, 36))?;
        let mut cache = TranscriptCache::default();
        let mut app = App {
            side: true,
            frame_view: true,
            ..Default::default()
        };
        let mut badge = |app: &App, cache: &mut TranscriptCache| -> io::Result<(String, String)> {
            terminal.draw(|f| {
                draw(f, app, cache);
            })?;
            let buf = terminal.backend().buffer();
            let badge: String = (68..99).map(|x| buf[(x, 26)].symbol()).collect();
            let (seq, digest) = badge.trim().split_once(' ').expect("frame badge");
            Ok((seq.to_owned(), digest.to_owned()))
        };
        let (first, original) = badge(&app, &mut cache)?;
        app.editor.set("same width draft".into());
        let (next, unchanged) = badge(&app, &mut cache)?;
        assert_ne!(first, next);
        assert_eq!(original, unchanged);
        app.entries.push(Entry {
            id: "1".into(),
            role: "user".into(),
            text: "changed transcript".into(),
        });
        assert_ne!(original, badge(&app, &mut cache)?.1);
        Ok(())
    }

    #[test]
    fn typing_on_a_new_prompt_line_does_not_move_the_transcript() -> io::Result<()> {
        let mut terminal = Terminal::new(TestBackend::new(100, 36))?;
        let mut cache = TranscriptCache::default();
        let mut app = App::default();
        let mut prompt_row = |text: &str| -> io::Result<u16> {
            app.editor.set(text.to_owned());
            terminal.draw(|f| {
                draw(f, &app, &mut cache);
            })?;
            let buffer = terminal.backend().buffer();
            Ok((0..36)
                .find(|&y| buffer[(2, y)].symbol() == "P")
                .expect("Prompt title"))
        };
        let before_newline = prompt_row("first line")?;
        let after_newline = prompt_row("first line\n")?;
        let after_typing = prompt_row("first line\ns")?;
        assert_eq!(
            after_newline, after_typing,
            "typing must not resize an existing line"
        );
        assert_eq!(before_newline - after_newline, 1);
        Ok(())
    }

    #[test]
    fn transcript_scrollbar_tracks_the_viewport_and_stays_on_the_border() -> io::Result<()> {
        let mut terminal = Terminal::new(TestBackend::new(10, 8))?;
        for (max_scroll, scroll_back, thumb_row) in
            [(100, 0, Some(6)), (100, 100, Some(1)), (0, 0, None)]
        {
            terminal.draw(|f| {
                let pane = f.area();
                let block = bordered(" Transcript ");
                let viewport = block.inner(pane);
                f.render_widget(block, pane);
                f.render_widget(Paragraph::new("12345678"), viewport);
                draw_transcript_scrollbar(f, pane, viewport, max_scroll, scroll_back);
            })?;
            let buffer = terminal.backend().buffer();
            assert_eq!(buffer[(8, 1)].symbol(), "8");
            assert_eq!(buffer[(9, 0)].symbol(), "┐");
            assert_eq!(buffer[(9, 7)].symbol(), "┘");
            assert_eq!((1..7).find(|&y| buffer[(9, y)].symbol() == "█"), thumb_row);
        }
        Ok(())
    }

    #[test]
    fn overlay_focus_restores_the_previous_interaction() {
        let mut app = App::default();
        for id in ["one", "two"] {
            app.put_surface(Surface {
                id: id.into(),
                slot: "custom".into(),
                float: true,
                ..Default::default()
            });
        }
        assert_eq!(app.active().as_deref(), Some("two"));
        app.surfaces[1].hidden = true;
        assert_eq!(app.active().as_deref(), Some("one"));
        app.remove("two");
        app.remove("one");
        assert_eq!(app.active(), None);
    }

    #[test]
    fn overlay_rectangle_is_clipped_to_the_screen() {
        let s = Surface {
            width: Some(999),
            height: Some(999),
            x: Some(999),
            y: Some(999),
            ..Default::default()
        };
        let screen = Rect::new(0, 0, 40, 20);
        assert_eq!(float_rect(&s, screen), screen);
    }

    #[test]
    fn editor_deletes_an_entire_grapheme() {
        let mut editor = Editor::default();
        editor.set("a👨‍👩‍👧‍👦".into());
        editor.edit(KeyEvent::new(KeyCode::Backspace, KeyModifiers::NONE), true);
        assert_eq!(editor.text, "a");
        assert_eq!(editor.cursor, 1);
    }
}

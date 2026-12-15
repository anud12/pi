//! pi-ui: ratatui frontend for the pi UI intent protocol.
//! Reads NDJSON intents from stdin, renders with ratatui, emits events on stdout.

mod app;
mod markdown;
mod protocol;
mod workspace;
mod workspace_transcript;

use std::io::{BufRead, Write};
use std::sync::mpsc::{channel, Receiver, Sender};

use app::{App, DialogState};
use crossterm::{
    event::{self, Event as KeyEvent, KeyCode, KeyboardEnhancementFlags, PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags},
    execute,
    terminal::{disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen},
};
use protocol::{Event, Intent};
use ratatui::{backend::CrosstermBackend, Terminal};

enum Msg {
    Intent(Intent),
    Key(KeyEvent),
    Tick,
    Eof,
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if matches!(args.get(1).map(String::as_str), Some("--workspace" | "--workspace-test")) {
        if let Err(error) = workspace::run(args[1] == "--workspace-test") {
            eprintln!("pi workspace: {error}");
            std::process::exit(1);
        }
        return;
    }
    let demo = args.iter().any(|a| a == "--demo");

    enable_raw_mode().expect("raw mode");
    let mut stdout = std::io::stdout();
    execute!(stdout, EnterAlternateScreen, PushKeyboardEnhancementFlags(KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES)).ok();
    let mut terminal = Terminal::new(CrosstermBackend::new(std::io::stdout())).expect("terminal");

    let (tx, rx): (Sender<Msg>, Receiver<Msg>) = channel();

    // stdin reader thread: NDJSON intents from the extension bridge
    let tx_in = tx.clone();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            if let Ok(intent) = serde_json::from_str::<Intent>(&line) {
                if tx_in.send(Msg::Intent(intent)).is_err() {
                    break;
                }
            }
        }
        let _ = tx_in.send(Msg::Eof);
    });

    // mouse capture + tick driver
    execute!(stdout, crossterm::event::EnableMouseCapture).ok();
    let tx2 = tx.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(100));
        if tx2.send(Msg::Tick).is_err() {
            break;
        }
    });

    let mut app = App::new();
    if demo {
        app.status = "demo mode".into();
        for (i, role) in ["system", "user", "assistant", "tool"].into_iter().enumerate() {
            app.transcript.push(protocol::TranscriptEntry {
                id: format!("demo-{i}"),
                role: role.into(),
                text: format!("{role} message {i}: the quick brown fox jumps over the lazy dog."),
                collapsed: false,
            });
        }
        app.widgets.push(("team".into(), vec!["● lead".into(), "▣ rex q2".into()]));
    }

    // Events go to stderr; stdout is owned by the ratatui renderer.
    let mut out = std::io::stderr();
    let _ = out.write_all(&Event::Ready.encode().into_bytes());

    'outer: loop {
        terminal.draw(|f| app.draw(f)).expect("draw");

        // Notify the custom screen of width changes (open + resize).
        if let Some(c) = &app.custom {
            let w = terminal.size().map(|s| s.width as usize).unwrap_or(80);
            if app.last_custom_width != Some(w) {
                app.last_custom_width = Some(w);
                emit(&mut out, &Event::CustomResize { id: c.id.clone(), width: w });
            }
        } else {
            app.last_custom_width = None;
        }

        // Place the hardware cursor at the custom editor's marker (for IME).
        if app.editor_active {
            if let Some((row, col)) = editor_cursor(&app.editor_lines) {
                let r = app.editor_rect;
                execute!(
                    std::io::stdout(),
                    crossterm::cursor::MoveTo(r.x + col, r.y + row),
                    crossterm::cursor::Show
                )
                .ok();
            }
        }

        // drain pending messages
        let mut dirty = false;
        while let Ok(msg) = rx.try_recv() {
            match msg {
                Msg::Tick => dirty = true,
                Msg::Eof => break 'outer,
                Msg::Intent(intent) => {
                    apply_intent(&mut app, intent, &mut out);
                    dirty = true;
                }
                Msg::Key(key) => {
                    if handle_key(&mut app, key, &mut out) {
                        break 'outer;
                    }
                    dirty = true;
                }
            }
        }
        // Always poll for terminal input; the tick thread keeps dirty true.
        if event::poll(std::time::Duration::from_millis(50)).unwrap_or(false) {
            if let Ok(ev) = event::read() {
                if tx.send(Msg::Key(ev)).is_err() {
                    break;
                }
            }
        }
    }

    disable_raw_mode().ok();
    execute!(
        std::io::stdout(),
        crossterm::event::DisableMouseCapture,
        PopKeyboardEnhancementFlags,
        LeaveAlternateScreen
    )
    .ok();
}

fn emit(out: &mut impl Write, ev: &Event) {
    let _ = out.write_all(ev.encode().as_bytes());
    let _ = out.flush();
}

fn apply_intent(app: &mut App, intent: Intent, out: &mut impl Write) {
    match intent {
        Intent::Hello { .. } => {}
        Intent::Append { entry } => app.transcript.push(entry),
        Intent::Replace { id, text } => {
            if let Some(e) = app.transcript.iter_mut().find(|e| e.id == id) {
                e.text = text;
            }
        }
        Intent::Clear => {
            app.transcript.clear();
            app.scroll = 0;
        }
        Intent::SetStatus { text, kind } => {
            app.status = text;
            app.status_kind = kind;
        }
        Intent::SetWidget { id, lines } => {
            match app.widgets.iter_mut().find(|(w, _)| *w == id) {
                Some((_, l)) => *l = lines,
                None => app.widgets.push((id, lines)),
            }
        }
        Intent::RemoveWidget { id } => app.widgets.retain(|(w, _)| *w != id),
        Intent::Dialog { id, kind, title, options, default_value } => {
            app.dialog = Some(DialogState {
                id,
                kind,
                title,
                options,
                selected: 0,
                input: default_value,
            });
        }
        Intent::CloseDialog { id } => {
            if app.dialog.as_ref().map(|d| d.id == id) == Some(true) {
                app.dialog = None;
            }
        }
        Intent::Theme { colors } => {
            for (k, v) in colors {
                if let Some(c) = crate::app::parse_color(&v) {
                    app.theme.insert(k, c);
                }
            }
        }
        Intent::CustomOpen { id, title } => {
            app.custom = Some(crate::app::CustomState { id, title, lines: Vec::new() });
        }
        Intent::CustomLines { id, lines } => {
            if let Some(c) = app.custom.as_mut().filter(|c| c.id == id) {
                c.lines = lines;
            }
        }
        Intent::CustomClose { id } => {
            if app.custom.as_ref().map(|c| c.id == id) == Some(true) {
                app.custom = None;
            }
        }
        Intent::SetHeader { lines } => app.header_lines = lines,
        Intent::SetFooter { lines } => app.footer_lines = lines,
        Intent::SetEditor { lines } => {
            app.editor_lines = lines;
            app.editor_active = true;
        }
        Intent::ClearEditor => {
            app.editor_lines.clear();
            app.editor_active = false;
        }
        Intent::InjectKey { key } => {
            if let Some(k) = key_event_from_name(&key) {
                handle_key(app, KeyEvent::Key(k), out);
            }
        }
    }
    let _ = out;
}

/// Build a crossterm KeyEvent from a key name (inverse of key_name).
fn key_event_from_name(name: &str) -> Option<crossterm::event::KeyEvent> {
    use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    let code = match name {
        "up" => KeyCode::Up,
        "down" => KeyCode::Down,
        "left" => KeyCode::Left,
        "right" => KeyCode::Right,
        "enter" => KeyCode::Enter,
        "esc" => KeyCode::Esc,
        "tab" => KeyCode::Tab,
        "backspace" => KeyCode::Backspace,
        "delete" => KeyCode::Delete,
        "home" => KeyCode::Home,
        "end" => KeyCode::End,
        "pageUp" => KeyCode::PageUp,
        "pageDown" => KeyCode::PageDown,
        _ => {
            if let Some(c) = name.strip_prefix("char:") {
                KeyCode::Char(c.chars().next()?)
            } else {
                return None;
            }
        }
    };
    Some(KeyEvent::new(code, KeyModifiers::NONE))
}

/// Locate the CURSOR_MARKER (\u{1}) in the editor lines; returns (row, col).
fn editor_cursor(lines: &[String]) -> Option<(u16, u16)> {
    for (row, l) in lines.iter().enumerate() {
        if let Some(col) = l.find('\u{1}') {
            return Some((row as u16, col as u16));
        }
    }
    None
}

fn key_name(code: KeyCode) -> String {
    match code {
        KeyCode::Up => "up".into(),
        KeyCode::Down => "down".into(),
        KeyCode::Left => "left".into(),
        KeyCode::Right => "right".into(),
        KeyCode::Enter => "enter".into(),
        KeyCode::Esc => "esc".into(),
        KeyCode::Tab => "tab".into(),
        KeyCode::Backspace => "backspace".into(),
        KeyCode::Delete => "delete".into(),
        KeyCode::Home => "home".into(),
        KeyCode::End => "end".into(),
        KeyCode::PageUp => "pageUp".into(),
        KeyCode::PageDown => "pageDown".into(),
        KeyCode::Char(c) => format!("char:{c}"),
        _ => "unknown".into(),
    }
}

fn handle_key(app: &mut App, key: KeyEvent, out: &mut impl Write) -> bool {
    // While a custom editor is active, forward keys to it.
    if app.editor_active {
        if let KeyEvent::Key(k) = key {
            emit(out, &Event::EditorKey { key: key_name(k.code) });
            return false;
        }
    }
    // While a custom screen owns the area, forward every key to it.
    if let Some(c) = &app.custom {
        if let KeyEvent::Key(k) = key {
            let id = c.id.clone();
            emit(out, &Event::CustomKey { id, key: key_name(k.code) });
            return false;
        }
    }
    match key {
        KeyEvent::Key(k) => match k.code {
            KeyCode::Char('c') if k.modifiers.contains(crossterm::event::KeyModifiers::CONTROL) => {
                emit(out, &Event::Action { action: "exit".into() });
                return true;
            }
            KeyCode::Esc => {
                if let Some(d) = &app.dialog {
                    let id = d.id.clone();
                    emit(out, &Event::DialogResult { id, value: None, index: None, cancelled: Some(true) });
                    app.dialog = None;
                } else {
                    emit(out, &Event::Action { action: "interrupt".into() });
                }
            }
            KeyCode::Up => {
                if let Some(d) = &mut app.dialog {
                    if d.kind == "select" && !d.options.is_empty() {
                        d.selected = d.selected.saturating_sub(1);
                    }
                } else if app.follow {
                    app.follow = false;
                    app.scroll = app.scroll.saturating_sub(1);
                }
            }
            KeyCode::Down => {
                if let Some(d) = &mut app.dialog {
                    if d.kind == "select" {
                        d.selected = (d.selected + 1).min(d.options.len().saturating_sub(1));
                    }
                } else {
                    app.follow = false;
                    app.scroll = (app.scroll + 1).min(app.transcript.len().saturating_sub(1));
                }
            }
            KeyCode::PageUp => {
                app.follow = false;
                app.scroll = app.scroll.saturating_sub(20);
            }
            KeyCode::PageDown => {
                app.follow = false;
                app.scroll = (app.scroll + 20).min(app.transcript.len().saturating_sub(1));
            }
            KeyCode::End => app.follow = true,
            KeyCode::Enter => {
                if app.dialog.is_none() && !app.editor.is_empty() {
                    let text = std::mem::take(&mut app.editor);
                    emit(out, &Event::EditorSubmit { text });
                } else if let Some(d) = app.dialog.take() {
                    match d.kind.as_str() {
                        "select" => emit(out, &Event::DialogResult {
                            id: d.id,
                            value: d.options.get(d.selected).cloned(),
                            index: Some(d.selected),
                            cancelled: None,
                        }),
                        "confirm" => emit(out, &Event::DialogResult {
                            id: d.id, value: Some("y".into()), index: None, cancelled: None,
                        }),
                        _ => emit(out, &Event::DialogResult {
                            id: d.id, value: Some(d.input), index: None, cancelled: None,
                        }),
                    }
                }
            }
            KeyCode::Char(c) => {
                if let Some(d) = &mut app.dialog {
                    if d.kind == "input" {
                        d.input.push(c);
                    } else if d.kind == "confirm" {
                        let id = d.id.clone();
                        let value = if c == 'y' { Some("y".to_string()) } else { Some("n".to_string()) };
                        emit(out, &Event::DialogResult { id, value, index: None, cancelled: None });
                        app.dialog = None;
                    }
                } else {
                    app.editor.push(c);
                }
            }
            KeyCode::Backspace => {
                if let Some(d) = &mut app.dialog {
                    if d.kind == "input" {
                        d.input.pop();
                    }
                } else {
                    app.editor.pop();
                }
            }
            _ => {}
        },
        KeyEvent::Mouse(m) => {
            use crossterm::event::{MouseEventKind, MouseButton};
            match m.kind {
                MouseEventKind::ScrollUp => {
                    app.follow = false;
                    app.scroll = app.scroll.saturating_sub(3);
                }
                MouseEventKind::ScrollDown => {
                    app.follow = false;
                    app.scroll = (app.scroll + 3).min(app.transcript.len().saturating_sub(1));
                }
                MouseEventKind::Down(MouseButton::Left) => {}
                _ => {}
            }
        }
        _ => {}
    }
    false
}
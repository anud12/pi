//! Minimal markdown -> ratatui Lines renderer (headings, emphasis, lists, code).

use pulldown_cmark::{Event, Parser, Tag, TagEnd};
use ratatui::{
    style::{Color, Modifier, Style},
    text::{Line, Span},
};

pub fn render_md(text: &str, base: Style) -> Vec<Line<'static>> {
    let mut out: Vec<Line<'static>> = Vec::new();
    let mut cur = String::new();
    let mut style = base;
    let mut depth = 0usize;

    let flush = |cur: &mut String, style: &Style, out: &mut Vec<Line<'static>>| {
        let trimmed = cur.trim_end();
        if !trimmed.is_empty() {
            out.push(Line::from(Span::styled(trimmed.to_string(), *style)));
        }
        cur.clear();
    };

    for ev in Parser::new(text) {
        match ev {
            Event::Start(Tag::Heading { .. }) => {
                flush(&mut cur, &style, &mut out);
                style = base.fg(Color::Cyan).add_modifier(Modifier::BOLD);
            }
            Event::End(TagEnd::Heading(_)) => {
                flush(&mut cur, &style, &mut out);
                style = base;
            }
            Event::Start(Tag::List(_)) => depth += 1,
            Event::End(TagEnd::List(_)) => {
                flush(&mut cur, &style, &mut out);
                depth = depth.saturating_sub(1);
            }
            // Fold the list bullet + indent into the accumulated text so it
            // travels with the item's content and survives later flushes.
            Event::Start(Tag::Item) => {
                flush(&mut cur, &style, &mut out);
                cur.push_str(&"  ".repeat(depth.saturating_sub(1)));
                cur.push_str("- ");
            }
            Event::Start(Tag::Strong) => style = style.add_modifier(Modifier::BOLD),
            Event::End(TagEnd::Strong) => style = style.remove_modifier(Modifier::BOLD),
            Event::Start(Tag::Emphasis) => style = style.add_modifier(Modifier::ITALIC),
            Event::End(TagEnd::Emphasis) => style = style.remove_modifier(Modifier::ITALIC),
            Event::Start(Tag::CodeBlock(_)) => style = style.fg(Color::Yellow),
            Event::End(TagEnd::CodeBlock) => {
                flush(&mut cur, &style, &mut out);
                style = base;
            }
            Event::Text(t) => cur.push_str(&t),
            Event::Code(t) => cur.push_str(&format!("`{t}`")),
            Event::SoftBreak | Event::HardBreak => flush(&mut cur, &style, &mut out),
            // Paragraph boundaries must flush too, or consecutive paragraphs
            // concatenate onto one line.
            Event::End(TagEnd::Paragraph) => flush(&mut cur, &style, &mut out),
            // Inline HTML (e.g. <name> placeholders) would otherwise vanish.
            Event::Html(t) | Event::InlineHtml(t) => cur.push_str(&t),
            Event::Rule => {
                flush(&mut cur, &style, &mut out);
                out.push(Line::from(Span::styled("─".repeat(40), base.fg(Color::DarkGray))));
            }
            _ => {}
        }
    }
    flush(&mut cur, &style, &mut out);
    if out.is_empty() && !text.trim().is_empty() {
        out.push(Line::from(Span::styled(text.to_string(), base)));
    }
    out
}
#[cfg(test)]
mod tests {
    use super::render_md;
    use ratatui::style::Style;

    #[test]
    fn paragraphs_do_not_concatenate() {
        let lines = render_md("first.\n\nsecond.", Style::default());
        let texts: Vec<String> = lines.iter().map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect()).collect();
        assert_eq!(texts.len(), 2);
        assert!(texts[0].contains("first."));
        assert!(texts[1].contains("second."));
    }

    #[test]
    fn inline_html_is_preserved() {
        let lines = render_md("add <name> here", Style::default());
        assert!(lines.iter().any(|l| l.to_string().contains("<name>")));
    }
}

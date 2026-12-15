//! Cache wrapped transcript rows by entry. Composer redraws and scrolling reuse this layout.
use std::collections::BTreeSet;

use ratatui::{
    style::Style,
    text::{Line, Span},
};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

#[derive(Default)]
pub(crate) struct TranscriptCache {
    width: u16,
    blocks: Vec<Vec<Line<'static>>>,
    // Exclusive end row of each transcript entry. Binary search locates the first visible entry.
    ends: Vec<usize>,
    dirty: BTreeSet<usize>,
}

impl TranscriptCache {
    pub(crate) fn invalidate(&mut self, index: usize) {
        if index < self.blocks.len() {
            self.dirty.insert(index);
        }
    }

    pub(crate) fn clear(&mut self) {
        self.blocks.clear();
        self.ends.clear();
        self.dirty.clear();
    }

    pub(crate) fn viewport(
        &mut self,
        width: u16,
        height: u16,
        scroll_back: usize,
        entries: usize,
        mut render: impl FnMut(usize) -> Vec<Line<'static>>,
    ) -> (Vec<Line<'static>>, usize) {
        if width == 0 || height == 0 {
            return (vec![], 0);
        }
        if self.width != width || self.blocks.len() > entries {
            self.clear();
            self.width = width;
        }
        let first = self.dirty.first().copied().unwrap_or(self.blocks.len());
        for index in std::mem::take(&mut self.dirty) {
            self.blocks[index] = wrap(render(index), width as usize);
        }
        for index in self.blocks.len()..entries {
            self.blocks.push(wrap(render(index), width as usize));
        }
        self.ends.truncate(first);
        let mut end = self.ends.last().copied().unwrap_or(0);
        for block in &self.blocks[first..] {
            end += block.len();
            self.ends.push(end);
        }

        let max_scroll = end.saturating_sub(height.into());
        let start = max_scroll.saturating_sub(scroll_back);
        let block = self.ends.partition_point(|&end| end <= start);
        let offset =
            start.saturating_sub(self.ends.get(block.wrapping_sub(1)).copied().unwrap_or(0));
        let visible = self.blocks[block..]
            .iter()
            .flatten()
            .skip(offset)
            .take(height.into())
            .cloned()
            .collect();
        (visible, max_scroll)
    }
}

#[derive(Clone, Copy)]
struct Glyph<'a> {
    text: &'a str,
    style: Style,
    cells: usize,
    whitespace: bool,
}

fn owned_line(glyphs: &[Glyph<'_>]) -> Line<'static> {
    let mut spans: Vec<Span<'static>> = Vec::new();
    for glyph in glyphs {
        if let Some(span) = spans.last_mut().filter(|span| span.style == glyph.style) {
            span.content.to_mut().push_str(glyph.text);
        } else {
            spans.push(Span::styled(glyph.text.to_owned(), glyph.style));
        }
    }
    Line::from(spans)
}

fn wrap(lines: Vec<Line<'static>>, width: usize) -> Vec<Line<'static>> {
    let mut rows = Vec::with_capacity(lines.len());
    for line in lines {
        if line.width() <= width
            && !line
                .spans
                .iter()
                .any(|span| span.content.contains(['\n', '\t']))
        {
            rows.push(line);
            continue;
        }
        let mut pending = Vec::with_capacity(width);
        let mut cells = 0;
        let mut breakpoint = None;
        for span in &line.spans {
            let style = line.style.patch(span.style);
            for grapheme in span.content.graphemes(true) {
                if matches!(grapheme, "\n" | "\r\n") {
                    rows.push(owned_line(&pending));
                    pending.clear();
                    cells = 0;
                    breakpoint = None;
                    continue;
                }
                let text = if grapheme == "\t" { "    " } else { grapheme };
                let glyph = Glyph {
                    text,
                    style,
                    cells: text.width(),
                    whitespace: text != "\u{a0}" && text.chars().all(char::is_whitespace),
                };
                if glyph.cells > width {
                    continue;
                }
                while cells + glyph.cells > width && !pending.is_empty() {
                    let end = breakpoint.unwrap_or(pending.len());
                    rows.push(owned_line(&pending[..end]));
                    pending.drain(..end);
                    cells = pending.iter().map(|glyph| glyph.cells).sum();
                    breakpoint = pending
                        .iter()
                        .rposition(|glyph| glyph.whitespace)
                        .map(|pos| pos + 1);
                }
                pending.push(glyph);
                cells += glyph.cells;
                if glyph.whitespace {
                    breakpoint = Some(pending.len());
                }
            }
        }
        rows.push(owned_line(&pending));
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edits_and_scrolling_do_not_reformat_history() {
        let mut cache = TranscriptCache::default();
        let label = |i| vec![Line::raw(format!("entry {i}"))];
        let (rows, max) = cache.viewport(20, 3, 0, 100, label);
        assert_eq!(max, 97);
        assert_eq!(rows[0].to_string(), "entry 97");
        let (rows, _) = cache.viewport(20, 3, 99, 100, |_| panic!("layout already cached"));
        assert_eq!(rows[0].to_string(), "entry 0");
        cache.invalidate(98);
        let (rows, _) = cache.viewport(20, 3, 0, 101, |i| {
            assert!(matches!(i, 98 | 100));
            label(i)
        });
        assert_eq!(rows[0].to_string(), "entry 98");
        assert_eq!(rows[2].to_string(), "entry 100");
    }

    #[test]
    fn layout_wraps_words_and_wide_cells_without_losing_style() {
        let style = Style::default().fg(ratatui::style::Color::Cyan);
        let rows = wrap(vec![Line::styled("ok 界界\nnew", style)], 4);
        assert_eq!(
            rows.iter().map(ToString::to_string).collect::<Vec<_>>(),
            ["ok ", "界界", "new"]
        );
        assert!(rows
            .iter()
            .all(|row| row.width() <= 4 && row.spans[0].style == style));
    }

    #[test]
    fn viewport_can_reach_rows_beyond_terminal_coordinate_limit() {
        let mut cache = TranscriptCache::default();
        let (rows, max) = cache.viewport(20, 2, 0, 70_000, |i| vec![Line::raw(i.to_string())]);
        assert_eq!(max, 69_998);
        assert_eq!(rows[0].to_string(), "69998");
        let (rows, _) = cache.viewport(20, 2, max, 70_000, |_| panic!("layout already cached"));
        assert_eq!(rows[0].to_string(), "0");
    }

    #[test]
    fn layout_recalculates_offsets_after_growth_and_resize() {
        let mut cache = TranscriptCache::default();
        let label = |_| vec![Line::raw("one two")];
        assert_eq!(cache.viewport(10, 1, 0, 3, label).1, 2);
        assert_eq!(cache.viewport(4, 1, 0, 3, label).1, 5);
        cache.invalidate(0);
        assert_eq!(
            cache
                .viewport(4, 1, 0, 3, |_| vec![Line::raw("one two six")])
                .1,
            6
        );
    }
}

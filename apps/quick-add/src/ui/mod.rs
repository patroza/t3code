//! The box itself: its text, pictures, lead and keys, drawn into plain pixels. The platform parts
//! only show those pixels and pass on input, so every system gets the same box.
mod paint;
pub mod picture;

use crate::core::{leads::Lead, outbox::PictureData, pairing::read_pairing_link, service::Draft};
use cosmic_text::{
    Action, Attrs, Buffer, Change, Cursor, Edit, Editor, Family, FontSystem, Metrics, Motion,
    Selection, Shaping, SwashCache, Wrap,
};
use paint::{Canvas, Palette};
use tiny_skia::Pixmap;

pub const WIDTH: u32 = 640;
/// The tallest the box gets. A platform can keep a window of this size and never resize it.
pub const MAX_HEIGHT: u32 = 440;
pub const THUMB: u32 = 64;

const PAD: f32 = 18.0;
const TOP: f32 = PAD - 4.0;
const LINE: f32 = 26.0;
const MAX_LINES: usize = 7;
const FOOTER: f32 = 40.0;
const ROW: f32 = 30.0;
const MAX_ROWS: usize = 8;

#[derive(Clone, Debug, PartialEq)]
pub enum Key {
    Text(String),
    Enter,
    Escape,
    Tab,
    Backspace,
    Delete,
    Left,
    Right,
    Up,
    Down,
    Home,
    End,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Mods {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
}

/// What the pointer did, in the box's own units.
#[derive(Clone, Copy, Debug)]
pub enum Mouse {
    /// The first, second or third press in quick succession.
    Press {
        x: f32,
        y: f32,
        count: u8,
    },
    Move {
        x: f32,
        y: f32,
    },
    Release,
    Scroll {
        lines: f32,
    },
}

/// What is under the pointer. Later ones lie on top.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Spot {
    Text,
    Target,
    Lead(usize),
    Remove(u64),
}

struct Area {
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    spot: Spot,
}

/// What the platform has to do after a key.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Nothing,
    Redraw,
    Hide,
    Send,
    /// Connect the server this link belongs to. The box stays open.
    Pair(String),
    Copy(String),
    Paste,
}

struct Attached {
    id: u64,
    data: PictureData,
    thumb: Option<Pixmap>,
}

struct Picker {
    query: String,
    index: usize,
}

pub struct Ui {
    fonts: FontSystem,
    glyphs: SwashCache,
    editor: Editor<'static>,
    undo: Vec<Change>,
    redo: Vec<Change>,
    scale: f32,
    pub dark: bool,
    pictures: Vec<Attached>,
    next_id: u64,
    leads: Vec<(Lead, Option<String>)>,
    paired: bool,
    /// Fixed while the box is open, so a refreshed list never moves it.
    target: Option<(Lead, Option<String>)>,
    /// The lead that was asked for is not there. The user picks one; none is picked for them.
    unaimed: bool,
    picker: Option<Picker>,
    /// Where things were drawn last.
    areas: Vec<Area>,
    selecting: bool,
    pub note: Option<String>,
}

fn attrs() -> Attrs<'static> {
    let family = if cfg!(windows) {
        Family::Name("Segoe UI")
    } else {
        Family::SansSerif
    };
    Attrs::new().family(family)
}

/// The leads whose name and server hold every word of the query.
fn search(leads: &[(Lead, Option<String>)], query: &str) -> Vec<usize> {
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    let fits = |(lead, server): &(Lead, Option<String>)| {
        let name = format!("{} {}", lead.title, server.as_deref().unwrap_or(""));
        let name = name.to_lowercase();
        words.iter().all(|word| name.contains(word))
    };
    let found = leads.iter().enumerate().filter(|(_, row)| fits(row));
    found.map(|(index, _)| index).collect()
}

impl Ui {
    pub fn new(dark: bool) -> Self {
        let mut fonts = FontSystem::new();
        let mut buffer = Buffer::new(&mut fonts, Metrics::new(18.0, LINE));
        buffer.set_wrap(Wrap::WordOrGlyph);
        let mut ui = Self {
            fonts,
            glyphs: SwashCache::new(),
            editor: Editor::new(buffer),
            undo: Vec::new(),
            redo: Vec::new(),
            scale: 0.0,
            dark,
            pictures: Vec::new(),
            next_id: 0,
            leads: Vec::new(),
            paired: false,
            target: None,
            unaimed: false,
            picker: None,
            areas: Vec::new(),
            selecting: false,
            note: None,
        };
        ui.set_scale(1.0);
        ui
    }

    pub fn set_scale(&mut self, scale: f32) {
        if self.scale == scale {
            return;
        }
        self.scale = scale;
        self.editor.with_buffer_mut(|buffer| {
            buffer.set_metrics_and_size(
                Metrics::new(18.0 * scale, LINE * scale),
                Some((WIDTH as f32 - 2.0 * PAD) * scale),
                Some(LINE * scale),
            );
        });
        self.fit();
    }

    /// Grows the text area with its text, up to its limit, and keeps the cursor in view.
    fn fit(&mut self) {
        let (fonts, scale) = (&mut self.fonts, self.scale);
        let all = Some(LINE * scale * MAX_LINES as f32);
        let cursor = self.editor.cursor();
        self.editor.with_buffer_mut(|buffer| {
            let width = buffer.size().0;
            buffer.set_size(width, all);
            buffer.shape_until_cursor(fonts, cursor, false);
            let lines = if buffer.scroll().line > 0 || buffer.scroll().vertical > 0.0 {
                MAX_LINES
            } else {
                buffer.layout_runs().count().clamp(1, MAX_LINES)
            };
            buffer.set_size(width, Some(LINE * scale * lines as f32));
            buffer.shape_until_cursor(fonts, cursor, false);
        });
    }

    fn text_height(&self) -> f32 {
        self.editor
            .with_buffer(|buffer| buffer.size().1.unwrap_or(0.0) / self.scale)
    }

    pub fn text(&self) -> String {
        self.editor.with_buffer(|buffer| {
            let lines: Vec<&str> = buffer.lines.iter().map(|line| line.text()).collect();
            lines.join("\n")
        })
    }

    pub fn is_empty(&self) -> bool {
        self.pictures.is_empty() && self.text().trim().is_empty()
    }

    fn holds_pairing_link(&self) -> bool {
        self.pictures.is_empty() && read_pairing_link(&self.text()).is_some()
    }

    fn set_text(&mut self, text: &str) {
        self.editor.with_buffer_mut(|buffer| {
            buffer.set_text(text, &attrs(), Shaping::Advanced, None);
        });
        self.editor.set_selection(Selection::None);
        self.editor.set_cursor(Cursor::new(0, 0));
        self.editor
            .action(&mut self.fonts, Action::Motion(Motion::BufferEnd));
        self.undo.clear();
        self.redo.clear();
        self.fit();
    }

    /// Newest leads. The one that is picked stays, as long as it exists.
    pub fn set_leads(&mut self, leads: Vec<(Lead, Option<String>)>, paired: bool) {
        self.leads = leads;
        self.paired = paired;
        let kept = self.target.take().and_then(|(old, _)| {
            self.leads
                .iter()
                .find(|(lead, _)| lead.thread == old.thread && lead.server == old.server)
        });
        let first = self.leads.first().filter(|_| !self.unaimed);
        self.target = kept.or(first).cloned();
        if let Some(picker) = &self.picker {
            let last = self.matches(&picker.query).len().saturating_sub(1);
            if let Some(picker) = &mut self.picker {
                picker.index = picker.index.min(last);
            }
        }
    }

    /// Readies the box to be shown. A draft from last time keeps its lead.
    pub fn open(&mut self, leads: Vec<(Lead, Option<String>)>, paired: bool) {
        self.picker = None;
        self.unaimed = false;
        if self.is_empty() {
            self.target = None;
        }
        self.set_leads(leads, paired);
    }

    pub fn target(&self) -> Option<&Lead> {
        self.target.as_ref().map(|(lead, _)| lead)
    }

    /// Points the box at one lead, or at none until the user picks one.
    pub fn aim(&mut self, thread: Option<&str>) {
        let wanted = |(lead, _): &&(Lead, Option<String>)| Some(lead.thread.as_str()) == thread;
        self.target = self.leads.iter().find(wanted).cloned();
        self.unaimed = self.target.is_none();
        self.picker = None;
    }

    pub fn insert(&mut self, text: &str) {
        let text = text.replace("\r\n", "\n").replace('\r', "\n");
        if let Some(picker) = &mut self.picker {
            picker.query.push_str(text.lines().next().unwrap_or(""));
            picker.index = 0;
            return;
        }
        self.edit(|editor, _| editor.insert_string(&text, None));
    }

    fn edit(&mut self, change: impl FnOnce(&mut Editor<'static>, &mut FontSystem)) {
        self.editor.start_change();
        change(&mut self.editor, &mut self.fonts);
        if let Some(change) = self.editor.finish_change()
            && !change.items.is_empty()
        {
            self.undo.push(change);
            self.redo.clear();
        }
        self.fit();
    }

    fn step_history(&mut self, back: bool) {
        let (from, to) = if back {
            (&mut self.undo, &mut self.redo)
        } else {
            (&mut self.redo, &mut self.undo)
        };
        let Some(mut change) = from.pop() else {
            return;
        };
        change.reverse();
        self.editor.set_selection(Selection::None);
        self.editor.apply_change(&change);
        to.push(change);
        self.fit();
    }

    /// Adds a pasted picture. Its small image comes later through `set_thumb`.
    pub fn attach(&mut self, data: PictureData) -> u64 {
        self.next_id += 1;
        self.pictures.push(Attached {
            id: self.next_id,
            data,
            thumb: None,
        });
        self.next_id
    }

    pub fn set_thumb(&mut self, id: u64, thumb: Pixmap) {
        if let Some(picture) = self.pictures.iter_mut().find(|picture| picture.id == id) {
            picture.thumb = Some(thumb);
        }
    }

    pub fn take_draft(&mut self) -> Option<Draft> {
        let (lead, _) = self.target.take()?;
        let draft = Draft {
            server: lead.server,
            thread: lead.thread,
            lead: lead.title,
            text: self.text().trim().to_owned(),
            pictures: self
                .pictures
                .drain(..)
                .map(|picture| picture.data)
                .collect(),
        };
        self.set_text("");
        self.note = None;
        Some(draft)
    }

    /// Puts a message back, ahead of what was typed since. Returns its pictures' ids.
    pub fn give_back(&mut self, draft: Draft, reason: String) -> Vec<(u64, PictureData)> {
        let typed = self.text();
        let between = if typed.is_empty() { "" } else { "\n\n" };
        self.set_text(&format!("{}{between}{typed}", draft.text));
        self.note = Some(format!("Not sent to {}: {reason}", draft.lead));
        if let Some(found) = self
            .leads
            .iter()
            .find(|(lead, _)| lead.thread == draft.thread)
        {
            self.target = Some(found.clone());
        }
        draft
            .pictures
            .into_iter()
            .map(|data| (self.attach(data.clone()), data))
            .collect()
    }

    fn matches(&self, query: &str) -> Vec<usize> {
        search(&self.leads, query)
    }

    pub fn key(&mut self, key: Key, mods: Mods) -> Outcome {
        if self.picker.is_some() {
            return self.picker_key(key, mods);
        }
        let shortcut = mods.ctrl && !mods.alt;
        let motion = match key {
            Key::Escape => return Outcome::Hide,
            Key::Tab => {
                self.open_picker();
                return Outcome::Redraw;
            }
            Key::Enter if mods.shift => {
                self.edit(|editor, fonts| editor.action(fonts, Action::Enter));
                return Outcome::Redraw;
            }
            Key::Enter if self.holds_pairing_link() => {
                let link = self.text();
                // The link is a secret, so no undo step keeps it.
                self.set_text("");
                return Outcome::Pair(link);
            }
            Key::Enter if self.is_empty() || self.target.is_none() => return Outcome::Nothing,
            Key::Enter => return Outcome::Send,
            Key::Text(text) if shortcut => {
                return match text.to_lowercase().as_str() {
                    "v" => Outcome::Paste,
                    "c" => self
                        .editor
                        .copy_selection()
                        .map_or(Outcome::Nothing, Outcome::Copy),
                    "x" => match self.editor.copy_selection() {
                        Some(text) => {
                            self.edit(|editor, _| {
                                editor.delete_selection();
                            });
                            Outcome::Copy(text)
                        }
                        None => Outcome::Nothing,
                    },
                    "a" => {
                        self.editor
                            .action(&mut self.fonts, Action::Motion(Motion::BufferEnd));
                        self.editor
                            .set_selection(Selection::Normal(Cursor::new(0, 0)));
                        Outcome::Redraw
                    }
                    "z" => {
                        self.step_history(!mods.shift);
                        Outcome::Redraw
                    }
                    "y" => {
                        self.step_history(false);
                        Outcome::Redraw
                    }
                    _ => Outcome::Nothing,
                };
            }
            Key::Text(text) => {
                if text.chars().all(char::is_control) {
                    return Outcome::Nothing;
                }
                self.insert(&text);
                return Outcome::Redraw;
            }
            Key::Backspace | Key::Delete => {
                let start = self.editor.cursor() == Cursor::new(0, 0);
                let selected = self.editor.selection() != Selection::None;
                if key == Key::Backspace && start && !selected {
                    self.pictures.pop();
                    return Outcome::Redraw;
                }
                let (word, one) = if key == Key::Backspace {
                    (Motion::LeftWord, Action::Backspace)
                } else {
                    (Motion::RightWord, Action::Delete)
                };
                self.edit(|editor, fonts| {
                    if shortcut && !selected {
                        editor.set_selection(Selection::Normal(editor.cursor()));
                        editor.action(fonts, Action::Motion(word));
                        editor.delete_selection();
                    } else {
                        editor.action(fonts, one);
                    }
                });
                return Outcome::Redraw;
            }
            Key::Left if shortcut => Motion::LeftWord,
            Key::Right if shortcut => Motion::RightWord,
            Key::Home if shortcut => Motion::BufferStart,
            Key::End if shortcut => Motion::BufferEnd,
            Key::Left => Motion::Left,
            Key::Right => Motion::Right,
            Key::Up => Motion::Up,
            Key::Down => Motion::Down,
            Key::Home => Motion::Home,
            Key::End => Motion::End,
        };
        if !mods.shift {
            self.editor.set_selection(Selection::None);
        } else if self.editor.selection() == Selection::None {
            self.editor
                .set_selection(Selection::Normal(self.editor.cursor()));
        }
        self.editor.action(&mut self.fonts, Action::Motion(motion));
        self.fit();
        Outcome::Redraw
    }

    fn open_picker(&mut self) {
        if self.leads.len() > 1 || self.unaimed {
            // The one written to before this one, so Tab, Enter reaches it.
            let index = self.target.as_ref().map_or(0, |(target, _)| {
                usize::from(self.leads[0].0.thread == target.thread)
            });
            self.picker = Some(Picker {
                query: String::new(),
                index,
            });
        }
    }

    fn spot(&self, x: f32, y: f32) -> Option<Spot> {
        let inside = |area: &&Area| {
            (area.x..area.x + area.w).contains(&x) && (area.y..area.y + area.h).contains(&y)
        };
        self.areas.iter().rev().find(inside).map(|area| area.spot)
    }

    /// Whether the pointer should look like a text cursor here.
    pub fn is_text(&self, x: f32, y: f32) -> bool {
        self.spot(x, y) == Some(Spot::Text)
    }

    pub fn mouse(&mut self, mouse: Mouse) -> Outcome {
        let scale = self.scale;
        let in_text = |x: f32, y: f32| {
            let (left, top) = (x - PAD, y - TOP);
            ((left * scale) as i32, (top * scale) as i32)
        };
        let action = match mouse {
            Mouse::Release => {
                self.selecting = false;
                return Outcome::Nothing;
            }
            Mouse::Move { x, y } if self.selecting => {
                let (x, y) = in_text(x, y);
                Action::Drag { x, y }
            }
            Mouse::Move { .. } => return Outcome::Nothing,
            Mouse::Scroll { lines } => {
                let pixels = lines * LINE * scale;
                self.editor
                    .action(&mut self.fonts, Action::Scroll { pixels });
                return Outcome::Redraw;
            }
            Mouse::Press { x, y, count } => match self.spot(x, y) {
                None => return Outcome::Nothing,
                Some(Spot::Remove(id)) => {
                    self.pictures.retain(|picture| picture.id != id);
                    return Outcome::Redraw;
                }
                Some(Spot::Lead(index)) => {
                    self.target = self.leads.get(index).cloned();
                    self.picker = None;
                    return Outcome::Redraw;
                }
                Some(Spot::Target) => {
                    if self.picker.take().is_none() {
                        self.open_picker();
                    }
                    return Outcome::Redraw;
                }
                Some(Spot::Text) => {
                    self.picker = None;
                    self.selecting = true;
                    let (x, y) = in_text(x, y);
                    match count {
                        1 => Action::Click { x, y },
                        2 => Action::DoubleClick { x, y },
                        _ => Action::TripleClick { x, y },
                    }
                }
            },
        };
        self.editor.action(&mut self.fonts, action);
        Outcome::Redraw
    }

    fn picker_key(&mut self, key: Key, mods: Mods) -> Outcome {
        let Some(mut picker) = self.picker.take() else {
            return Outcome::Nothing;
        };
        let found = self.matches(&picker.query);
        let last = found.len().saturating_sub(1);
        let mut pick = None;
        match key {
            Key::Escape => return Outcome::Redraw,
            Key::Enter => pick = found.get(picker.index),
            Key::Tab if mods.shift => picker.index = picker.index.checked_sub(1).unwrap_or(last),
            Key::Tab | Key::Down => {
                picker.index = if picker.index >= last {
                    0
                } else {
                    picker.index + 1
                }
            }
            Key::Up => picker.index = picker.index.checked_sub(1).unwrap_or(last),
            Key::Backspace => {
                picker.query.pop();
                picker.index = 0;
            }
            Key::Text(text) if !mods.ctrl && !text.chars().all(char::is_control) => {
                let digit = text
                    .parse::<usize>()
                    .ok()
                    .filter(|_| picker.query.is_empty());
                pick = digit.and_then(|digit| found.get(digit.checked_sub(1)?));
                if pick.is_none() {
                    picker.query.push_str(&text);
                    picker.index = 0;
                }
            }
            _ => {}
        }
        match pick {
            Some(&index) => self.target = Some(self.leads[index].clone()),
            None => self.picker = Some(picker),
        }
        Outcome::Redraw
    }

    /// The box's height as it is now.
    pub fn height(&self) -> u32 {
        let mut height = PAD + self.text_height() + FOOTER;
        if !self.pictures.is_empty() {
            height += THUMB as f32 + 10.0;
        }
        if self.note.is_some() {
            height += 24.0;
        }
        if let Some(picker) = &self.picker {
            let rows = self.matches(&picker.query).len().clamp(1, MAX_ROWS);
            height += rows as f32 * ROW + 8.0;
        }
        (height.ceil() as u32).min(MAX_HEIGHT)
    }

    /// Draws the box at the top of the pixmap and leaves the rest clear.
    pub fn draw(&mut self, pixmap: &mut Pixmap) {
        pixmap.fill(tiny_skia::Color::TRANSPARENT);
        let colors = Palette::new(self.dark);
        let pairing = self.holds_pairing_link();
        let (scale, width, height) = (self.scale, WIDTH as f32, self.height() as f32);
        let mut canvas = Canvas {
            pixmap,
            scale,
            fonts: &mut self.fonts,
            glyphs: &mut self.glyphs,
        };
        canvas.panel(width, height, &colors);

        let mut areas = Vec::new();
        let mut area = |x, y, w, h, spot| areas.push(Area { x, y, w, h, spot });
        let mut y = TOP;
        let empty = self
            .editor
            .with_buffer(|buffer| buffer.lines.iter().all(|line| line.text().is_empty()));
        if empty {
            let hint = match &self.target {
                Some(_) => "Write a message or paste a screenshot",
                None if self.paired => "No lead threads yet. Start one in T3 Code.",
                None => "Paste a pairing link from T3 Code to connect",
            };
            canvas.label(hint, PAD + 3.0, y, width, 18.0, LINE, colors.muted);
        }
        canvas.editor(&mut self.editor, PAD, y, &colors, self.picker.is_none());
        let tall = self.editor.with_buffer(|b| b.size().1.unwrap_or(0.0)) / scale;
        area(0.0, 0.0, width, y + tall + 4.0, Spot::Text);
        y += tall + 8.0;

        if !self.pictures.is_empty() {
            let size = THUMB as f32;
            let fit = ((width - 2.0 * PAD) / (size + 8.0)) as usize;
            for (index, picture) in self.pictures.iter().take(fit).enumerate() {
                let x = PAD + index as f32 * (size + 8.0);
                canvas.thumb(picture.thumb.as_ref(), x, y, size, &colors);
                area(x + size - 22.0, y, 22.0, 22.0, Spot::Remove(picture.id));
            }
            y += size + 10.0;
        }
        if let Some(note) = &self.note {
            canvas.label(note, PAD, y, width - 2.0 * PAD, 13.0, 20.0, colors.warning);
            y += 24.0;
        }

        if pairing {
            let text = "Connect this device to that server";
            canvas.label(text, PAD, y, 330.0, 14.0, 20.0, colors.accent);
        } else if let Some((lead, server)) = &self.target {
            area(0.0, y - 4.0, 400.0, 30.0, Spot::Target);
            let mut x = PAD;
            x += canvas.label("→ ", x, y, 40.0, 14.0, 20.0, colors.accent);
            x += canvas.label(&lead.title, x, y, 250.0, 14.0, 20.0, colors.text);
            if let Some(server) = server {
                canvas.label(server, x + 8.0, y, 150.0, 14.0, 20.0, colors.muted);
            }
        } else if self.unaimed {
            area(0.0, y - 4.0, 400.0, 30.0, Spot::Target);
            canvas.label("No lead picked", PAD, y, 330.0, 14.0, 20.0, colors.warning);
        }
        let hints = match (&self.picker, self.leads.len()) {
            _ if pairing => "Enter connect   Esc close",
            (Some(_), _) => "1–9 or type a name",
            (None, 0 | 1) => "Enter send   Esc close",
            (None, _) => "Tab lead   Enter send   Esc close",
        };
        canvas.label_right(hints, width - PAD, y, 12.0, 20.0, colors.muted);
        y += 28.0;

        if let Some(picker) = &self.picker {
            canvas.line(PAD, y - 2.0, width - 2.0 * PAD, colors.border);
            y += 4.0;
            let found = search(&self.leads, &picker.query);
            if found.is_empty() {
                let text = format!("No lead matches “{}”", picker.query);
                canvas.label(&text, PAD + 8.0, y + 5.0, width, 14.0, 20.0, colors.muted);
            }
            let first = picker.index.saturating_sub(MAX_ROWS - 1);
            for (row, &index) in found.iter().enumerate().skip(first).take(MAX_ROWS) {
                let (lead, server) = &self.leads[index];
                area(0.0, y, width, ROW, Spot::Lead(index));
                if row == picker.index {
                    canvas.highlight(PAD - 6.0, y, width - 2.0 * PAD + 12.0, ROW, &colors);
                }
                let number = if row < 9 && picker.query.is_empty() {
                    (row + 1).to_string()
                } else {
                    String::new()
                };
                canvas.label(&number, PAD + 4.0, y + 5.0, 20.0, 13.0, 20.0, colors.muted);
                let x = PAD + 26.0;
                let used = canvas.label(&lead.title, x, y + 5.0, 420.0, 14.0, 20.0, colors.text);
                if let Some(server) = server {
                    let x = x + used + 8.0;
                    canvas.label(server, x, y + 5.0, 140.0, 14.0, 20.0, colors.muted);
                }
                y += ROW;
            }
        }
        self.areas = areas;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lead(thread: &str) -> (Lead, Option<String>) {
        let lead = Lead {
            server: "s".into(),
            thread: thread.into(),
            title: format!("Lead {thread}"),
            wrote_at: 0,
        };
        (lead, None)
    }

    fn press(ui: &mut Ui, key: Key) -> Outcome {
        ui.key(key, Mods::default())
    }

    fn typed(ui: &mut Ui, text: &str) {
        for letter in text.chars() {
            press(ui, Key::Text(letter.into()));
        }
    }

    #[test]
    fn sends_to_the_last_lead_or_another_two_keys_away() {
        let mut ui = Ui::new(true);
        let leads = vec![lead("a"), lead("b"), lead("c")];
        ui.open(leads.clone(), true);
        assert_eq!(press(&mut ui, Key::Enter), Outcome::Nothing);
        typed(&mut ui, "hi");
        ui.key(
            Key::Enter,
            Mods {
                shift: true,
                ..Mods::default()
            },
        );
        typed(&mut ui, "there");
        assert_eq!(press(&mut ui, Key::Enter), Outcome::Send);
        let draft = ui.take_draft().unwrap();
        assert_eq!(
            (draft.thread.as_str(), draft.text.as_str()),
            ("a", "hi\nthere")
        );
        assert!(ui.is_empty());

        for (keys, thread) in [
            ([Key::Tab, Key::Enter], "b"),
            ([Key::Tab, Key::Text("3".into())], "c"),
        ] {
            ui.open(leads.clone(), true);
            typed(&mut ui, "x");
            for key in keys {
                press(&mut ui, key);
            }
            assert_eq!(ui.take_draft().unwrap().thread, thread);
        }
    }

    #[test]
    fn the_mouse_picks_a_lead_removes_a_picture_and_places_the_cursor() {
        let mut ui = Ui::new(true);
        ui.open(vec![lead("a"), lead("b"), lead("c")], true);
        typed(&mut ui, "one two");
        for byte in [1, 2] {
            ui.attach(PictureData {
                mime: "image/png".into(),
                bytes: vec![byte],
            });
        }
        let click = |ui: &mut Ui, spot: Spot, count: u8| {
            ui.draw(&mut Pixmap::new(WIDTH, MAX_HEIGHT).unwrap());
            let area = ui.areas.iter().find(|area| area.spot == spot).unwrap();
            let (x, y) = (area.x + area.w / 2.0, area.y + area.h / 2.0);
            ui.mouse(Mouse::Press { x, y, count });
            ui.mouse(Mouse::Release);
        };
        click(&mut ui, Spot::Remove(1), 1);
        click(&mut ui, Spot::Target, 1);
        click(&mut ui, Spot::Lead(2), 1);
        let (x, y) = (PAD + 2.0, TOP + 5.0);
        ui.mouse(Mouse::Press { x, y, count: 2 });
        typed(&mut ui, "1");
        let draft = ui.take_draft().unwrap();
        assert_eq!((draft.thread.as_str(), draft.text.as_str()), ("c", "1 two"));
        assert_eq!(draft.pictures[0].bytes, [2]);
        assert_eq!(draft.pictures.len(), 1);
    }

    #[test]
    fn a_missing_lead_is_never_replaced_by_another_one() {
        let mut ui = Ui::new(true);
        let leads = vec![lead("a"), lead("b")];
        ui.open(leads.clone(), true);
        ui.aim(None);
        typed(&mut ui, "x");
        ui.set_leads(leads.clone(), true);
        assert_eq!(press(&mut ui, Key::Enter), Outcome::Nothing);
        press(&mut ui, Key::Tab);
        press(&mut ui, Key::Text("2".into()));
        assert_eq!(press(&mut ui, Key::Enter), Outcome::Send);
        assert_eq!(ui.take_draft().unwrap().thread, "b");

        ui.open(leads, true);
        ui.aim(Some("b"));
        assert_eq!(ui.target().unwrap().thread, "b");
    }

    #[test]
    fn a_draft_keeps_its_lead_and_a_refused_message_comes_back() {
        let mut ui = Ui::new(false);
        ui.open(vec![lead("a"), lead("b")], true);
        typed(&mut ui, "x");
        assert_eq!(press(&mut ui, Key::Escape), Outcome::Hide);
        ui.open(vec![lead("b"), lead("a")], true);
        let mut draft = ui.take_draft().unwrap();
        assert_eq!(draft.thread, "a");

        draft.pictures.push(PictureData {
            mime: "image/png".into(),
            bytes: vec![1],
        });
        typed(&mut ui, "later");
        ui.give_back(draft, "No.".into());
        assert_eq!(ui.text(), "x\n\nlater");
        let draft = ui.take_draft().unwrap();
        assert_eq!((draft.thread.as_str(), draft.pictures.len()), ("a", 1));
    }
}

//! What the box does, the same on every system. A platform shows it, feeds it input and carries
//! out the `Act` it gets back.
use crate::{
    core::{
        outbox::PictureData,
        service::{Draft, Event, Service},
        vault::SystemKeyring,
    },
    platform::Command,
    ui::{self, Key, Mods, Mouse, Outcome, Ui},
};
use std::{sync::Arc, thread};
use tiny_skia::Pixmap;

/// Everything that reaches the box from another thread or program.
pub enum Input {
    Command(Command),
    Service(Event),
    PastedText(String),
    PastedPictures(Vec<PictureData>),
    Thumb(u64, Pixmap),
    Dark(bool),
}

#[derive(Debug, PartialEq)]
pub enum Act {
    Nothing,
    Redraw,
    Show,
    Hide,
    Quit,
    Copy(String),
    Paste,
    /// Tell the user with a system notification. A click on it shows the box.
    Tell {
        title: String,
        body: String,
    },
}

pub struct App {
    pub ui: Ui,
    service: Service,
    later: Arc<dyn Fn(Input) + Send + Sync>,
    open: bool,
    /// The lead a command asked for, by id or name.
    wanted: Option<String>,
}

impl App {
    /// `later` hands an input to the platform's own event loop.
    pub fn start(later: impl Fn(Input) + Send + Sync + 'static) -> Result<Self, String> {
        let later: Arc<dyn Fn(Input) + Send + Sync> = Arc::new(later);
        let service = Service::start(SystemKeyring, {
            let later = later.clone();
            move |event| later(Input::Service(event))
        })
        .map_err(|error| error.to_string())?;
        let mut app = Self {
            ui: Ui::new(true),
            service,
            later,
            open: false,
            wanted: None,
        };
        // Drawn once out of sight, so the first box finds its fonts loaded and its text shaped.
        app.ui.open(app.service.leads(), app.service.paired());
        if let Some(mut pixmap) = Pixmap::new(ui::WIDTH, ui::MAX_HEIGHT) {
            app.ui.draw(&mut pixmap);
        }
        Ok(app)
    }

    /// The platform calls this right before it shows the box.
    pub fn opened(&mut self) {
        self.open = true;
        self.ui.open(self.service.leads(), self.service.paired());
        if self.wanted.is_some() {
            self.aim();
            self.note_status();
        } else {
            self.reclaim();
        }
        self.service.refresh();
    }

    pub fn closed(&mut self) {
        self.open = false;
        self.wanted = None;
    }

    pub fn input(&mut self, input: Input) -> Act {
        match input {
            Input::Command(Command::Quit) => return Act::Quit,
            Input::Command(Command::Hide) => return Act::Hide,
            Input::Command(Command::Toggle { lead })
                if self.open && self.is_at(lead.as_deref()) =>
            {
                return Act::Hide;
            }
            Input::Command(Command::Show { lead } | Command::Toggle { lead }) => {
                self.wanted = lead;
                if !self.open {
                    return Act::Show;
                }
                if self.wanted.is_some() {
                    self.aim();
                    self.note_status();
                }
            }
            Input::Service(Event::Changed) if !self.open => return Act::Nothing,
            Input::Service(Event::Changed) => {
                self.refill();
                self.note_status();
            }
            Input::Service(Event::News { title, body }) if !self.open => {
                return Act::Tell { title, body };
            }
            Input::Service(Event::News { .. }) => {
                self.refill();
                self.reclaim();
            }
            Input::Service(Event::NotSaved(draft, reason)) => {
                self.give_back(draft, reason);
                return if self.open { Act::Redraw } else { Act::Show };
            }
            Input::Service(Event::Paired(result)) => {
                self.refill();
                self.ui.note = Some(match result {
                    Ok(name) => format!("Connected to {name}."),
                    Err(reason) => reason,
                });
            }
            Input::PastedText(text) => self.ui.insert(&text),
            Input::PastedPictures(pictures) => {
                for picture in pictures {
                    let id = self.ui.attach(picture.clone());
                    self.make_thumb(id, picture);
                }
            }
            Input::Thumb(id, thumb) => self.ui.set_thumb(id, thumb),
            Input::Dark(dark) => self.ui.dark = dark,
        }
        Act::Redraw
    }

    pub fn key(&mut self, key: Key, mods: Mods) -> Act {
        let outcome = self.ui.key(key, mods);
        self.carry_out(outcome)
    }

    pub fn mouse(&mut self, mouse: Mouse) -> Act {
        let outcome = self.ui.mouse(mouse);
        self.carry_out(outcome)
    }

    fn carry_out(&mut self, outcome: Outcome) -> Act {
        match outcome {
            Outcome::Nothing => Act::Nothing,
            Outcome::Redraw => Act::Redraw,
            Outcome::Hide => Act::Hide,
            Outcome::Copy(text) => Act::Copy(text),
            Outcome::Paste => Act::Paste,
            Outcome::Send => {
                if let Some(draft) = self.ui.take_draft() {
                    self.service.send(draft);
                }
                Act::Hide
            }
            Outcome::Pair(link) => {
                self.ui.note = Some("Connecting…".into());
                self.service.pair(link);
                Act::Redraw
            }
        }
    }

    fn refill(&mut self) {
        self.ui
            .set_leads(self.service.leads(), self.service.paired());
        // The list on disk may not have had the lead yet.
        if self.wanted.is_some() && self.ui.target().is_none() {
            self.aim();
        }
    }

    fn aim(&mut self) {
        if let Some(wanted) = &self.wanted {
            let found = self.service.find(wanted).ok();
            self.ui.aim(found.as_deref());
        }
    }

    /// Whether the box already points at this lead. Any lead will do when none is named.
    fn is_at(&self, lead: Option<&str>) -> bool {
        lead.is_none_or(|lead| {
            let found = self.service.find(lead).ok();
            found.is_some() && self.ui.target().map(|target| &target.thread) == found.as_ref()
        })
    }

    /// Puts a refused message back into the box, unless something else is being written there.
    fn reclaim(&mut self) {
        self.note_status();
        if self.ui.is_empty()
            && let Some((draft, reason)) = self.service.take_refused()
        {
            self.give_back(draft, reason);
        }
    }

    fn give_back(&mut self, draft: Draft, reason: String) {
        for (id, picture) in self.ui.give_back(draft, reason) {
            self.make_thumb(id, picture);
        }
    }

    fn make_thumb(&self, id: u64, picture: PictureData) {
        let later = self.later.clone();
        thread::spawn(move || {
            // Twice its size, so it stays sharp on a dense screen.
            if let Some(thumb) = ui::picture::thumbnail(&picture, 2 * ui::THUMB) {
                later(Input::Thumb(id, thumb));
            }
        });
    }

    fn note_status(&mut self) {
        let status = self.service.status();
        let missing = self
            .wanted
            .as_deref()
            .filter(|_| self.ui.target().is_none());
        let away = self
            .ui
            .target()
            .filter(|lead| self.service.is_away(&lead.server));
        self.ui.note = if let Some(Err(reason)) = missing.map(|wanted| self.service.find(wanted)) {
            Some(reason)
        } else if let Some(name) = status.signed_out.first() {
            Some(format!(
                "{name} no longer knows this device. Paste a new pairing link here."
            ))
        } else if status.refused > 0 {
            Some("A message was refused. It comes back here once the box is empty.".into())
        } else {
            match status.waiting {
                0 if away.is_some() => Some(
                    "This lead's server is away. What you send waits here until it is back.".into(),
                ),
                0 => None,
                1 => Some("1 message waits for its server.".into()),
                count => Some(format!("{count} messages wait for their server.")),
            }
        };
    }
}

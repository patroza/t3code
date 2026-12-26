#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::{command, run};

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{command, run};

/// What a second start of the app, or a shortcut, asks the running one to do.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Command {
    Toggle,
    Show,
    Hide,
    Quit,
}

impl Command {
    pub fn parse(text: &str) -> Option<Self> {
        Some(match text.trim() {
            "toggle" => Self::Toggle,
            "show" => Self::Show,
            "hide" => Self::Hide,
            "quit" => Self::Quit,
            _ => return None,
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Toggle => "toggle",
            Self::Show => "show",
            Self::Hide => "hide",
            Self::Quit => "quit",
        }
    }
}

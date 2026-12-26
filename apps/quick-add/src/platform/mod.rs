#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::{command, run};
#[cfg(not(windows))]
pub fn attach_terminal() {}

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{attach_terminal, command, run};

/// What a second start of the app, or a shortcut, asks the running one to do. `lead` is a lead's id
/// or name.
#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    Toggle { lead: Option<String> },
    Show { lead: Option<String> },
    Hide,
    Quit,
}

/// The longest command a running app reads.
const MAX_COMMAND: u64 = 1024;

impl Command {
    pub fn new(word: &str, lead: Option<String>) -> Option<Self> {
        Some(match word {
            "toggle" => Self::Toggle { lead },
            "show" => Self::Show { lead },
            "hide" => Self::Hide,
            "quit" => Self::Quit,
            _ => return None,
        })
    }

    /// Reads what `to_text` wrote.
    pub fn parse(text: &str) -> Option<Self> {
        let (word, lead) = text.split_once('\n').unwrap_or((text, ""));
        Self::new(word, Some(lead.to_owned()).filter(|lead| !lead.is_empty()))
    }

    pub fn to_text(&self) -> String {
        let (word, lead) = match self {
            Self::Toggle { lead } => ("toggle", lead.as_deref()),
            Self::Show { lead } => ("show", lead.as_deref()),
            Self::Hide => ("hide", None),
            Self::Quit => ("quit", None),
        };
        format!("{word}\n{}", lead.unwrap_or(""))
    }

    /// What starts the app when it is not running yet.
    fn opens(&self) -> bool {
        matches!(self, Self::Toggle { .. } | Self::Show { .. })
    }
}

//! The leads of every paired server, kept on disk so the box can show them at once. Holds no
//! address and no token.
use super::files;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fs, path::PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Lead {
    pub server: String,
    pub thread: String,
    pub title: String,
    /// When the user last wrote to it, in milliseconds.
    pub wrote_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct KnownServer {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Leads {
    pub servers: Vec<KnownServer>,
    leads: Vec<Lead>,
    /// Messages sent from here, which the servers' lists may not know of yet.
    #[serde(default)]
    sent_at: HashMap<String, i64>,
    /// Names that were asked for, with the lead they meant, so a renamed lead is still found.
    #[serde(default)]
    names: HashMap<String, String>,
}

fn path() -> PathBuf {
    files::state_dir().join("leads.json")
}

impl Leads {
    pub fn load() -> Self {
        fs::read(path())
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) -> std::io::Result<()> {
        files::private_dir(&files::state_dir())?;
        files::replace(&path(), &serde_json::to_vec(self)?)
    }

    /// The lead written to last comes first.
    pub fn sorted(&self) -> Vec<Lead> {
        let mut leads = self.leads.clone();
        for lead in &mut leads {
            let sent = self.sent_at.get(&lead.thread).copied().unwrap_or(0);
            lead.wrote_at = lead.wrote_at.max(sent);
        }
        leads.sort_by_key(|lead| std::cmp::Reverse(lead.wrote_at));
        leads
    }

    /// The thread of the lead with this id or name. The reason why not is for the user.
    pub fn find(&mut self, wanted: &str) -> Result<String, String> {
        let wanted = wanted.trim();
        let exists = |thread: &str| self.leads.iter().any(|lead| lead.thread == thread);
        if exists(wanted) {
            return Ok(wanted.to_owned());
        }
        let key = wanted.to_lowercase();
        let mut found: Vec<&str> = self
            .leads
            .iter()
            .filter(|lead| lead.title.trim().to_lowercase() == key)
            .map(|lead| lead.thread.as_str())
            .collect();
        let known = self.names.get(&key).filter(|thread| exists(thread));
        if let Some(known) = known
            && !found.contains(&known.as_str())
        {
            found.push(known);
        }
        match found.as_slice() {
            [thread] => {
                let thread = (*thread).to_owned();
                self.names.insert(key, thread.clone());
                Ok(thread)
            }
            [] => Err(format!(
                "No lead is called “{wanted}”. Press Tab to pick one."
            )),
            _ => Err(format!(
                "“{wanted}” fits several leads. Press Tab to pick one."
            )),
        }
    }

    pub fn server_name(&self, id: &str) -> Option<&str> {
        self.servers
            .iter()
            .find(|server| server.id == id)
            .map(|server| server.name.as_str())
    }

    /// Two servers on one machine carry the same name, so the second gets a number.
    pub fn add_server(&mut self, mut server: KnownServer) {
        self.servers.retain(|known| known.id != server.id);
        let taken = |name: &str| self.servers.iter().any(|known| known.name == name);
        if taken(&server.name) {
            let numbered = (2..).map(|number| format!("{} {number}", server.name));
            if let Some(free) = numbered.into_iter().find(|name| !taken(name)) {
                server.name = free;
            }
        }
        self.servers.push(server);
    }

    pub fn remove_server(&mut self, id: &str) {
        self.servers.retain(|known| known.id != id);
        self.leads.retain(|lead| lead.server != id);
    }

    /// Replaces one server's leads. The others keep theirs, reachable or not.
    pub fn refresh(&mut self, server: &str, leads: Vec<Lead>) {
        self.leads.retain(|lead| lead.server != server);
        self.leads.extend(leads);
        let known: std::collections::HashSet<_> =
            self.leads.iter().map(|lead| lead.thread.clone()).collect();
        self.sent_at.retain(|thread, _| known.contains(thread));
    }

    pub fn sent(&mut self, thread: &str, at: i64) {
        self.sent_at.insert(thread.to_owned(), at);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lead(server: &str, thread: &str, wrote_at: i64) -> Lead {
        Lead {
            server: server.into(),
            thread: thread.into(),
            title: thread.into(),
            wrote_at,
        }
    }

    #[test]
    fn a_name_finds_its_lead_after_a_rename_and_never_guesses() {
        let mut leads = Leads::default();
        leads.refresh("a", vec![lead("a", "Shop", 1), lead("a", "Tax", 2)]);
        assert_eq!(leads.find("shop").unwrap(), "Shop");
        assert!(leads.find("Sho").is_err());

        let renamed = |title: &str| Lead {
            title: title.into(),
            ..lead("a", "Shop", 1)
        };
        leads.refresh("a", vec![renamed("Store"), lead("a", "Tax", 2)]);
        leads.names.remove("store");
        assert_eq!(leads.find("SHOP").unwrap(), "Shop");
        assert_eq!(leads.find("store").unwrap(), "Shop");

        // Another lead has the old name now, so it could mean either.
        let other = Lead {
            title: "shop".into(),
            ..lead("a", "new", 3)
        };
        leads.refresh("a", vec![renamed("Store"), other]);
        assert!(leads.find("shop").unwrap_err().contains("several"));
        assert_eq!(leads.find("new").unwrap(), "new");
    }

    #[test]
    fn servers_with_the_same_name_stay_apart_and_pairing_again_keeps_it() {
        let mut leads = Leads::default();
        for id in ["a", "b", "b"] {
            leads.add_server(KnownServer {
                id: id.into(),
                name: "desk".into(),
            });
        }
        assert_eq!(leads.server_name("a"), Some("desk"));
        assert_eq!(leads.server_name("b"), Some("desk 2"));
        assert_eq!(leads.servers.len(), 2);
    }

    #[test]
    fn last_written_lead_is_first_and_an_unreachable_server_keeps_its_leads() {
        let mut leads = Leads::default();
        leads.refresh("a", vec![lead("a", "a1", 10), lead("a", "a2", 30)]);
        leads.refresh("b", vec![lead("b", "b1", 20)]);
        leads.sent("b1", 40);
        let order = |leads: &Leads| -> Vec<String> {
            leads.sorted().into_iter().map(|lead| lead.thread).collect()
        };
        assert_eq!(order(&leads), ["b1", "a2", "a1"]);
        leads.refresh("a", vec![lead("a", "a1", 50)]);
        assert_eq!(order(&leads), ["a1", "b1"]);
    }
}

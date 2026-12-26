//! Runs everything slow away from the window: disk, keyring and servers.
use super::{
    api::{self, Failure, Server},
    files,
    leads::{KnownServer, Lead, Leads},
    outbox::{Entry, Outbox, PictureData},
    pairing::read_pairing_link,
    vault::Vault,
};
use crate::ui::picture::sendable;
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Condvar, Mutex, MutexGuard,
        mpsc::{self, Sender},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

pub enum Event {
    /// The leads, the waiting messages or a server's state changed.
    Changed,
    /// The message could not be saved on this computer. It goes back into the box.
    NotSaved(Draft, String),
    /// The name of the server that is connected now, or why it is not.
    Paired(Result<String, String>),
    /// Something the user has to hear about even while the box is closed.
    News { title: String, body: String },
}

/// How long a message may wait before the user hears of it.
const LONG_WAIT: Duration = Duration::from_secs(10 * 60);

#[derive(Clone)]
pub struct Draft {
    pub server: String,
    pub thread: String,
    pub lead: String,
    pub text: String,
    pub pictures: Vec<PictureData>,
}

#[derive(Default, Clone)]
pub struct Status {
    pub waiting: usize,
    pub refused: usize,
    /// Servers that no longer know this device, by name.
    pub signed_out: Vec<String>,
}

#[derive(Default)]
struct State {
    leads: Leads,
    status: Status,
    signed_out: HashSet<String>,
    /// Servers that did not answer the last time.
    away: HashSet<String>,
    /// Servers with a thread sending to them right now.
    sending: HashSet<String>,
    refreshing: HashSet<String>,
    refreshed: Option<Instant>,
    /// Counts up to wake threads that rest between attempts.
    nudge: u64,
}

struct Inner {
    vault: Box<dyn Vault>,
    /// One message or keyring change at a time.
    outbox: Mutex<Outbox>,
    sign_ins: Mutex<HashMap<String, Server>>,
    /// The window waits for this one, so nobody holds it while using the disk or the network.
    state: Mutex<State>,
    /// One writer of the lead list at a time.
    list_file: Mutex<()>,
    wake: Condvar,
    notify: Box<dyn Fn(Event) + Send + Sync>,
}

pub struct Service {
    inner: Arc<Inner>,
    save: Option<Sender<Draft>>,
    saver: Option<JoinHandle<()>>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn retry_delay(attempt: u32) -> Duration {
    Duration::from_secs((1u64 << attempt.min(8)).min(300))
}

impl Service {
    pub fn start(
        vault: impl Vault + 'static,
        notify: impl Fn(Event) + Send + Sync + 'static,
    ) -> std::io::Result<Self> {
        let inner = Arc::new(Inner {
            vault: Box::new(vault),
            outbox: Mutex::new(Outbox::open(&files::state_dir())?),
            sign_ins: Mutex::default(),
            state: Mutex::new(State {
                leads: Leads::load(),
                ..State::default()
            }),
            list_file: Mutex::default(),
            wake: Condvar::new(),
            notify: Box::new(notify),
        });
        let (save, drafts) = mpsc::channel::<Draft>();
        let saver = thread::spawn({
            let inner = inner.clone();
            move || {
                inner.deliver();
                for draft in drafts {
                    inner.save(draft);
                }
            }
        });
        Ok(Self {
            inner,
            save: Some(save),
            saver: Some(saver),
        })
    }

    pub fn leads(&self) -> Vec<(Lead, Option<String>)> {
        let state = locked(&self.inner.state);
        let several = state.leads.servers.len() > 1;
        let leads = state.leads.sorted().into_iter();
        leads
            .map(|lead| {
                let name = state.leads.server_name(&lead.server);
                let name = name.filter(|_| several);
                let label = match (name, state.away.contains(&lead.server)) {
                    (Some(name), true) => Some(format!("{name}, away")),
                    (None, true) => Some("away".into()),
                    (name, false) => name.map(str::to_owned),
                };
                (lead, label)
            })
            .collect()
    }

    /// The thread of the lead with this id or name, or why there is none.
    pub fn find(&self, wanted: &str) -> Result<String, String> {
        locked(&self.inner.state).leads.find(wanted)
    }

    pub fn is_away(&self, server: &str) -> bool {
        locked(&self.inner.state).away.contains(server)
    }

    pub fn paired(&self) -> bool {
        !locked(&self.inner.state).leads.servers.is_empty()
    }

    pub fn status(&self) -> Status {
        locked(&self.inner.state).status.clone()
    }

    /// Returns at once. The message is saved, then sent, in the background.
    pub fn send(&self, draft: Draft) {
        if let Some(save) = &self.save {
            let _ = save.send(draft);
        }
    }

    /// Called when the box opens: asks every server for its leads and tries waiting messages now.
    pub fn refresh(&self) {
        {
            let mut state = locked(&self.inner.state);
            state.nudge += 1;
            self.inner.wake.notify_all();
            let recent = |at: Instant| at.elapsed() < Duration::from_secs(5);
            if state.refreshed.is_some_and(recent) {
                return;
            }
            state.refreshed = Some(Instant::now());
        }
        let inner = self.inner.clone();
        thread::spawn(move || inner.refresh_all());
    }

    /// Connects a server in the background and answers with `Event::Paired`.
    pub fn pair(&self, link: String) {
        let inner = self.inner.clone();
        thread::spawn(move || {
            let result = pair(inner.vault.as_ref(), &link);
            // A new sign-in replaces what is known, and messages that waited for it can go.
            locked(&inner.sign_ins).clear();
            let saved = Leads::load();
            {
                let mut state = locked(&inner.state);
                state.leads = saved;
                state.signed_out.clear();
                state.status.signed_out.clear();
                state.nudge += 1;
            }
            inner.wake.notify_all();
            (inner.notify)(Event::Paired(result));
        });
    }

    /// Hands back the oldest message a server refused.
    pub fn take_refused(&self) -> Option<(Draft, String)> {
        if locked(&self.inner.state).status.refused == 0 {
            return None;
        }
        let outbox = locked(&self.inner.outbox);
        let entry = outbox
            .entries()
            .ok()?
            .into_iter()
            .find(|entry| entry.message.refused.is_some())?;
        let bytes = entry.pictures().ok()?;
        let message = entry.message.clone();
        let mimes = message.pictures.into_iter().map(|picture| picture.mime);
        let draft = Draft {
            server: message.server,
            thread: message.thread,
            lead: message.lead,
            text: message.text,
            pictures: mimes
                .zip(bytes)
                .map(|(mime, bytes)| PictureData { mime, bytes })
                .collect(),
        };
        entry.remove().ok()?;
        self.inner.count(&outbox);
        Some((draft, message.refused?))
    }
}

impl Drop for Service {
    /// Waits until every message is on disk. Sending goes on at the next start.
    fn drop(&mut self) {
        self.save = None;
        if let Some(saver) = self.saver.take() {
            let _ = saver.join();
        }
    }
}

/// Signs this device in with a pairing link. Returns the server's name.
pub fn pair(vault: &dyn Vault, link: &str) -> Result<String, String> {
    let target = read_pairing_link(link).ok_or("This is not a T3 Code pairing link.")?;
    let server = api::pair(&target).map_err(|failure| match failure {
        Failure::SignedOut => "The link was already used or has expired.".into(),
        Failure::Unreachable(reason) => format!("Could not reach the server: {reason}"),
        Failure::Refused(reason) => reason,
    })?;
    vault.write(&server)?;
    let mut leads = Leads::load();
    leads.add_server(KnownServer {
        id: server.id.clone(),
        name: server.name.clone(),
    });
    let name = leads.server_name(&server.id).unwrap_or_default().to_owned();
    if let Ok(list) = server.leads() {
        leads.refresh(&server.id, list);
    }
    leads.save().map_err(|error| error.to_string())?;
    Ok(name)
}

/// Forgets a server here. Its sign-in ends in T3 Code, under the paired devices.
pub fn forget(vault: &dyn Vault, name: &str) -> Result<(), String> {
    let mut leads = Leads::load();
    let ids: Vec<String> = leads
        .servers
        .iter()
        .filter(|server| server.name == name || server.id == name)
        .map(|server| server.id.clone())
        .collect();
    if ids.is_empty() {
        return Err(format!("No paired server is called {name}."));
    }
    for id in ids {
        vault.remove(&id)?;
        leads.remove_server(&id);
    }
    leads.save().map_err(|error| error.to_string())
}

impl Inner {
    fn save(self: &Arc<Self>, mut draft: Draft) {
        draft.pictures = draft.pictures.into_iter().map(sendable).collect();
        let added = {
            let outbox = locked(&self.outbox);
            let added = outbox.add(
                &draft.server,
                &draft.thread,
                &draft.lead,
                &draft.text,
                &draft.pictures,
            );
            self.count(&outbox);
            added
        };
        match added {
            Ok(()) => {
                let now = api::now_ms();
                locked(&self.state).leads.sent(&draft.thread, now);
                self.save_leads();
                self.deliver();
            }
            Err(error) => (self.notify)(Event::NotSaved(draft, error.to_string())),
        }
    }

    fn save_leads(&self) {
        let _writing = locked(&self.list_file);
        let leads = locked(&self.state).leads.clone();
        let _ = leads.save();
    }

    fn count(&self, outbox: &Outbox) {
        let Ok(entries) = outbox.entries() else {
            return;
        };
        let refused = entries
            .iter()
            .filter(|entry| entry.message.refused.is_some())
            .count();
        let mut state = locked(&self.state);
        state.status.refused = refused;
        state.status.waiting = entries.len() - refused;
    }

    fn sign_in(&self, id: &str) -> Result<Server, Failure> {
        // Held over the keyring and a renewal, so two threads never renew the same sign-in.
        let mut known = locked(&self.sign_ins);
        let mut server = match known.get(id) {
            Some(server) => server.clone(),
            None => self
                .vault
                .read(id)
                .map_err(Failure::Unreachable)?
                .ok_or(Failure::SignedOut)?,
        };
        match server.renew() {
            Ok(true) => self.vault.write(&server).map_err(Failure::Unreachable)?,
            // The old sign-in is still good for days.
            Ok(false) | Err(Failure::Unreachable(_)) => {}
            Err(failure) => return Err(failure),
        }
        known.insert(id.to_owned(), server.clone());
        Ok(server)
    }

    fn news(&self, title: String, body: impl Into<String>) {
        let body = body.into();
        (self.notify)(Event::News { title, body });
    }

    /// Remembers how a server answered, and speaks up when it no longer knows this device.
    fn note<T>(&self, id: &str, result: &Result<T, Failure>) {
        let signed_out = matches!(result, Err(Failure::SignedOut));
        let mut state = locked(&self.state);
        if matches!(result, Err(Failure::Unreachable(_))) {
            // Whether it still knows this device is as open as before.
            state.away.insert(id.to_owned());
            return;
        }
        state.away.remove(id);
        let first = if signed_out {
            state.signed_out.insert(id.to_owned())
        } else {
            state.signed_out.remove(id);
            false
        };
        let names = state.signed_out.iter();
        let names = names.filter_map(|id| state.leads.server_name(id).map(str::to_owned));
        state.status.signed_out = names.collect();
        let name = state.leads.server_name(id).unwrap_or("A server").to_owned();
        drop(state);
        if signed_out {
            // Pairing again writes a new sign-in, so read it afresh next time.
            locked(&self.sign_ins).remove(id);
        }
        if first {
            self.news(
                format!("{name} no longer knows this device"),
                "Open Quick Add and paste a new pairing link. Messages wait until then.",
            );
        }
    }

    fn refresh_all(self: &Arc<Self>) {
        // Pairing happens in another process and leaves its result here.
        let servers = {
            let saved = Leads::load();
            let mut state = locked(&self.state);
            if saved.servers != state.leads.servers {
                state.leads = saved;
            }
            state.leads.servers.clone()
        };
        for KnownServer { id, .. } in servers {
            if !locked(&self.state).refreshing.insert(id.clone()) {
                continue;
            }
            let inner = self.clone();
            thread::spawn(move || {
                let result = inner.sign_in(&id).and_then(|server| server.leads());
                inner.note(&id, &result);
                let mut state = locked(&inner.state);
                state.refreshing.remove(&id);
                if let Ok(leads) = result {
                    state.leads.refresh(&id, leads);
                    drop(state);
                    inner.save_leads();
                }
                (inner.notify)(Event::Changed);
            });
        }
    }

    /// Starts one sender for each server that has messages waiting and none sending yet.
    fn deliver(self: &Arc<Self>) {
        let outbox = locked(&self.outbox);
        self.count(&outbox);
        let entries = outbox.entries().unwrap_or_default();
        let mut state = locked(&self.state);
        for entry in entries {
            let id = entry.message.server;
            if entry.message.refused.is_none() && state.sending.insert(id.clone()) {
                let inner = self.clone();
                thread::spawn(move || inner.drain(&id));
            }
        }
    }

    fn head(&self, server: &str) -> Option<Entry> {
        let outbox = locked(&self.outbox);
        let entries = outbox.entries().unwrap_or_default();
        let head = entries
            .into_iter()
            .find(|entry| entry.message.server == server && entry.message.refused.is_none());
        if head.is_none() {
            // Under the outbox lock, so a message added now starts a sender of its own.
            locked(&self.state).sending.remove(server);
        }
        head
    }

    fn drain(&self, id: &str) {
        let mut attempt = 0;
        let mut told = false;
        while let Some(mut entry) = self.head(id) {
            let nudge = locked(&self.state).nudge;
            let result = entry
                .pictures()
                .map_err(|error| Failure::Refused(error.to_string()))
                .and_then(|pictures| self.sign_in(id)?.send(&entry.message, &pictures));
            self.note(id, &result);
            let lead = entry.message.lead.clone();
            match result {
                Ok(()) => {
                    attempt = 0;
                    if std::mem::take(&mut told) {
                        self.news(format!("Sent to {lead}"), "The server is back.");
                    }
                    // If this fails it is sent again, and the server knows its id.
                    let _ = entry.remove();
                }
                Err(Failure::Refused(reason)) => {
                    attempt = 0;
                    // The server names the thread by its id, which says nothing to the user.
                    let id = format!("Thread {}", entry.message.thread);
                    let reason = reason.replace(&id, "This lead");
                    if entry.refuse(reason.clone()).is_err() {
                        self.rest(nudge, retry_delay(8));
                        continue;
                    }
                    self.count(&locked(&self.outbox));
                    self.news(
                        format!("Not sent to {lead}"),
                        format!("{reason} Open Quick Add to get your message back."),
                    );
                }
                Err(failure) => {
                    let away = matches!(failure, Failure::Unreachable(_));
                    if away && !told && entry.age() >= LONG_WAIT {
                        told = true;
                        self.news(
                            format!("A message to {lead} still waits"),
                            "Its server is away. It is sent as soon as the server is back.",
                        );
                    }
                    (self.notify)(Event::Changed);
                    self.rest(nudge, retry_delay(attempt));
                    attempt += 1;
                }
            }
            self.count(&locked(&self.outbox));
            (self.notify)(Event::Changed);
        }
    }

    /// Waits, or less when the box opens meanwhile.
    fn rest(&self, nudge: u64, delay: Duration) {
        let state = locked(&self.state);
        let _ = self
            .wake
            .wait_timeout_while(state, delay, |state| state.nudge == nudge);
    }
}

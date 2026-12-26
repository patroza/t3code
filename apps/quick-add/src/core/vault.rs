//! The system's keyring: one entry per server, holding its address, token and device key.
use super::api::Server;
use keyring::v1::Entry;

pub trait Vault: Send + Sync {
    fn read(&self, id: &str) -> Result<Option<Server>, String>;
    fn write(&self, server: &Server) -> Result<(), String>;
    fn remove(&self, id: &str) -> Result<(), String>;
}

pub struct SystemKeyring;

fn entry(id: &str) -> Result<Entry, String> {
    if let Err(error) = Entry::store_status() {
        return Err(format!("The system keyring is not available: {error}"));
    }
    Entry::new("t3-quick-add", id).map_err(|error| error.to_string())
}

impl Vault for SystemKeyring {
    fn read(&self, id: &str) -> Result<Option<Server>, String> {
        match entry(id)?.get_secret() {
            // The parser's message could quote the secret.
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| "The keyring entry is damaged. Pair again.".into()),
            Err(keyring::v1::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!("The system keyring did not answer: {error}")),
        }
    }

    fn write(&self, server: &Server) -> Result<(), String> {
        let bytes = serde_json::to_vec(server).map_err(|error| error.to_string())?;
        entry(&server.id)?
            .set_secret(&bytes)
            .map_err(|error| format!("The system keyring did not save the sign-in: {error}"))
    }

    fn remove(&self, id: &str) -> Result<(), String> {
        match entry(id)?.delete_credential() {
            Ok(()) | Err(keyring::v1::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

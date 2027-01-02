//! Messages on their way. Each is a folder on disk with its pictures, written before anything is
//! sent and removed once the server has answered, so none is lost and none arrives twice.
use super::{api::now_ms, device_key::new_id, files};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Picture {
    pub name: String,
    pub mime: String,
    file: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Message {
    /// The same for every attempt, which is what keeps a message from arriving twice.
    pub command_id: String,
    pub message_id: String,
    pub server: String,
    pub thread: String,
    pub lead: String,
    pub text: String,
    pub pictures: Vec<Picture>,
    /// Set when the server said no. The message stays until the user takes it back.
    #[serde(default)]
    pub refused: Option<String>,
}

/// A picture as it was pasted.
#[derive(Clone, Debug, PartialEq)]
pub struct PictureData {
    pub mime: String,
    pub bytes: Vec<u8>,
}

pub struct Outbox {
    dir: PathBuf,
}

pub struct Entry {
    dir: PathBuf,
    pub message: Message,
}

impl Outbox {
    pub fn open(state: &Path) -> io::Result<Self> {
        let dir = state.join("outbox");
        files::private_dir(&dir)?;
        for item in fs::read_dir(&dir)? {
            let path = item?.path();
            // Never finished, so the box still had the text when the app ended.
            if path.extension().is_some_and(|end| end == "part") {
                fs::remove_dir_all(path)?;
            }
        }
        Ok(Self { dir })
    }

    /// Returns once the message is safely on disk.
    pub fn add(
        &self,
        server: &str,
        thread: &str,
        lead: &str,
        text: &str,
        pictures: &[PictureData],
    ) -> io::Result<()> {
        let command_id = new_id();
        // Sorting the folder by name gives the order the messages were written in.
        let name = format!("{:015}-{command_id}", now_ms());
        let part = self.dir.join(format!("{name}.part"));
        files::private_dir(&part)?;
        let written = (|| {
            let mut stored = Vec::new();
            for (index, picture) in pictures.iter().enumerate() {
                let end = picture.mime.strip_prefix("image/").unwrap_or("png");
                let file = format!("{index}.{end}");
                files::write_synced(&part.join(&file), &picture.bytes)?;
                stored.push(Picture {
                    name: format!("pasted-image-{}.{end}", index + 1),
                    mime: picture.mime.clone(),
                    file,
                });
            }
            let message = Message {
                command_id,
                message_id: new_id(),
                server: server.into(),
                thread: thread.into(),
                lead: lead.into(),
                text: text.into(),
                pictures: stored,
                refused: None,
            };
            files::write_synced(&part.join("message.json"), &serde_json::to_vec(&message)?)?;
            files::sync_dir(&part)?;
            fs::rename(&part, self.dir.join(name))?;
            files::sync_dir(&self.dir)
        })();
        if written.is_err() {
            let _ = fs::remove_dir_all(&part);
        }
        written
    }

    /// Oldest first. A damaged entry is left where it is and skipped.
    pub fn entries(&self) -> io::Result<Vec<Entry>> {
        let mut dirs: Vec<PathBuf> = fs::read_dir(&self.dir)?
            .filter_map(|item| Some(item.ok()?.path()))
            .filter(|path| path.is_dir() && path.extension().is_none())
            .collect();
        dirs.sort();
        Ok(dirs
            .into_iter()
            .filter_map(|dir| {
                let bytes = fs::read(dir.join("message.json")).ok()?;
                let message = serde_json::from_slice(&bytes).ok()?;
                Some(Entry { dir, message })
            })
            .collect())
    }
}

impl Entry {
    /// How long ago the message was written.
    pub fn age(&self) -> Duration {
        let name = self.dir.file_name().and_then(|name| name.to_str());
        let written = name.and_then(|name| name.get(..15)?.parse::<i64>().ok());
        let since = now_ms() - written.unwrap_or_else(now_ms);
        Duration::from_millis(since.max(0) as u64)
    }

    pub fn pictures(&self) -> io::Result<Vec<Vec<u8>>> {
        self.message
            .pictures
            .iter()
            .map(|picture| fs::read(self.dir.join(&picture.file)))
            .collect()
    }

    pub fn refuse(&mut self, reason: String) -> io::Result<()> {
        self.message.refused = Some(reason);
        files::replace(
            &self.dir.join("message.json"),
            &serde_json::to_vec(&self.message)?,
        )
    }

    pub fn remove(self) -> io::Result<()> {
        // Without its message a folder is no entry, whatever happens to the rest of it.
        fs::remove_file(self.dir.join("message.json"))?;
        fs::remove_dir_all(self.dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_waiting_message_survives_a_restart_with_its_pictures_and_ids() {
        let state = std::env::temp_dir().join(new_id());
        let picture = PictureData {
            mime: "image/png".into(),
            bytes: vec![1, 2, 3],
        };
        let outbox = Outbox::open(&state).unwrap();
        outbox.add("s", "t", "Lead", "first", &[picture]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        outbox.add("s", "t", "Lead", "second", &[]).unwrap();
        fs::create_dir(state.join("outbox/9.part")).unwrap();
        let before = outbox.entries().unwrap();

        let mut after = Outbox::open(&state).unwrap().entries().unwrap();
        assert_eq!(after.len(), 2);
        assert_eq!(after[0].message, before[0].message);
        assert_eq!(after[0].message.text, "first");
        assert_eq!(after[0].pictures().unwrap(), [vec![1, 2, 3]]);

        after[0].refuse("No.".into()).unwrap();
        after.remove(1).remove().unwrap();
        let left = outbox.entries().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].message.refused.as_deref(), Some("No."));
        fs::remove_dir_all(state).unwrap();
    }
}

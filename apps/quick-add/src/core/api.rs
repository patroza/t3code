//! T3 Code's client API, as much of it as this app needs: pair, list leads, send a message.
use super::{device_key::DeviceKey, leads::Lead, outbox::Message, pairing::PairingTarget};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    net::{TcpStream, ToSocketAddrs},
    sync::{Arc, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tungstenite::{Message as Frame, WebSocket, stream::MaybeTlsStream};
use url::Url;

const ACCESS_TOKEN: &str = "urn:ietf:params:oauth:token-type:access_token";
const PAIRING_TOKEN: &str = "urn:t3:params:oauth:token-type:environment-bootstrap";
const LEAD_TAG: &str = "fork:lead";
/// What a message with pictures and no text says, as in T3 Code's own composer.
const PICTURES_ONLY: &str = include_str!("pictures_only.txt");
const RENEW_BEFORE_SECONDS: i64 = 15 * 24 * 60 * 60;

/// A paired server. Lives in the keyring only, so it has no `Debug`.
#[derive(Clone, Serialize, Deserialize)]
pub struct Server {
    pub id: String,
    pub name: String,
    pub base: String,
    token: String,
    expires_at: i64,
    key: String,
}

#[derive(Debug)]
pub enum Failure {
    /// The server cannot be reached right now.
    Unreachable(String),
    /// The server no longer knows this device.
    SignedOut,
    /// The server answered no. Trying the same again changes nothing.
    Refused(String),
}

type Result<T> = std::result::Result<T, Failure>;

fn unreachable(error: impl std::fmt::Display) -> Failure {
    Failure::Unreachable(error.to_string())
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as i64)
}

#[allow(deprecated)] // Its only alternative needs a C toolchain with NASM on Windows.
fn crypto() -> rustls::crypto::CryptoProvider {
    rustls::crypto::ring::default_provider()
}

fn agent() -> &'static ureq::Agent {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    AGENT.get_or_init(|| {
        let _ = crypto().install_default();
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(20)))
            .timeout_connect(Some(Duration::from_secs(5)))
            .max_redirects(0)
            // Nothing is kept open between uses.
            .max_idle_connections(0)
            .tls_config(
                ureq::tls::TlsConfig::builder()
                    .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                    .unversioned_rustls_crypto_provider(Arc::new(crypto()))
                    .build(),
            )
            .build()
            .into()
    })
}

fn join(base: &str, path: &str) -> Result<Url> {
    Url::parse(base)
        .and_then(|url| url.join(path))
        .map_err(|_| Failure::Refused("The server address is not valid.".into()))
}

fn check(status: u16) -> Result<()> {
    match status {
        200..=299 => Ok(()),
        401 | 403 => Err(Failure::SignedOut),
        426 => Err(Failure::Unreachable(
            "This server needs a newer version of Quick add.".into(),
        )),
        _ => Err(Failure::Unreachable(format!(
            "The server answered {status}."
        ))),
    }
}

#[derive(Deserialize)]
struct Descriptor {
    #[serde(rename = "environmentId")]
    id: String,
    label: String,
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
    token_type: String,
    expires_in: f64,
}

fn exchange(base: &str, key: &DeviceKey, subject: &str, kind: &str) -> Result<Token> {
    let url = join(base, "/oauth/token")?;
    let os = if cfg!(windows) { "Windows" } else { "Linux" };
    let mut form = vec![
        (
            "grant_type",
            "urn:ietf:params:oauth:grant-type:token-exchange",
        ),
        ("subject_token", subject),
        ("subject_token_type", kind),
        ("requested_token_type", ACCESS_TOKEN),
    ];
    if kind == PAIRING_TOKEN {
        form.extend([
            ("scope", "orchestration:read orchestration:operate"),
            ("client_label", "T3 Quick Add"),
            ("client_device_type", "desktop"),
            ("client_os", os),
        ]);
    }
    let mut response = agent()
        .post(url.as_str())
        .header("dpop", key.proof("POST", &url, None))
        .send_form(form)
        .map_err(unreachable)?;
    let status = response.status().as_u16();
    if status == 400 {
        return Err(Failure::SignedOut);
    }
    check(status)?;
    let token: Token = response.body_mut().read_json().map_err(unreachable)?;
    if token.token_type != "DPoP" {
        return Err(Failure::Refused(
            "This server is too old to sign this device in.".into(),
        ));
    }
    Ok(token)
}

pub fn pair(target: &PairingTarget) -> Result<Server> {
    let base = target.base.as_str();
    let mut response = agent()
        .get(join(base, "/.well-known/t3/environment")?.as_str())
        .call()
        .map_err(unreachable)?;
    check(response.status().as_u16())?;
    let descriptor: Descriptor = response.body_mut().read_json().map_err(unreachable)?;
    let key = DeviceKey::generate();
    let token = exchange(base, &key, &target.credential, PAIRING_TOKEN)?;
    Ok(Server {
        id: descriptor.id,
        name: descriptor.label,
        base: base.to_owned(),
        expires_at: now_ms() / 1000 + token.expires_in as i64,
        token: token.access_token,
        key: key.to_text(),
    })
}

#[derive(Deserialize)]
struct Shell {
    threads: Vec<ShellThread>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShellThread {
    id: String,
    title: String,
    #[serde(default)]
    tags: Option<Vec<String>>,
    lineage: Lineage,
    created_at: String,
    #[serde(default)]
    archived_at: Option<String>,
    #[serde(default)]
    latest_user_authored_message_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Lineage {
    #[serde(default)]
    relationship_to_parent: Option<String>,
}

/// Milliseconds of an ISO time in UTC, the only form the server writes.
fn iso_ms(text: &str) -> i64 {
    let number = |from: usize, to: usize| text.get(from..to).and_then(|part| part.parse().ok());
    let (Some(y), Some(m), Some(d), Some(h), Some(min), Some(s)) = (
        number(0, 4),
        number(5, 7),
        number(8, 10),
        number(11, 13),
        number(14, 16),
        number(17, 19),
    ) else {
        return 0;
    };
    let ms: i64 = number(20, 23).unwrap_or(0);
    let (y, m): (i64, i64) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let year = y.rem_euclid(400);
    let day = (153 * m + 2) / 5 + d - 1;
    let days = era * 146_097 + year * 365 + year / 4 - year / 100 + day - 719_468;
    (((days * 24 + h) * 60 + min) * 60 + s) * 1000 + ms
}

fn read_leads(server: &str, body: impl std::io::Read) -> serde_json::Result<Vec<Lead>> {
    let shell: Shell = serde_json::from_reader(std::io::BufReader::new(body))?;
    Ok(shell
        .threads
        .into_iter()
        .filter(|thread| {
            thread.archived_at.is_none()
                // A subagent starts with its parent's tags, which mean nothing on it.
                && thread.lineage.relationship_to_parent.as_deref() != Some("subagent")
                && thread.tags.iter().flatten().any(|tag| tag == LEAD_TAG)
        })
        .map(|thread| Lead {
            server: server.to_owned(),
            wrote_at: iso_ms(
                thread
                    .latest_user_authored_message_at
                    .as_deref()
                    .unwrap_or(&thread.created_at),
            ),
            thread: thread.id,
            title: thread.title,
        })
        .collect())
}

impl Server {
    fn key(&self) -> Result<DeviceKey> {
        DeviceKey::from_text(&self.key).ok_or(Failure::SignedOut)
    }

    /// Moves the sign-in's end further away once half of its month is over. True when it changed
    /// and has to be saved.
    pub fn renew(&mut self) -> Result<bool> {
        if self.expires_at - now_ms() / 1000 > RENEW_BEFORE_SECONDS {
            return Ok(false);
        }
        let token = exchange(&self.base, &self.key()?, &self.token, ACCESS_TOKEN)?;
        self.token = token.access_token;
        self.expires_at = now_ms() / 1000 + token.expires_in as i64;
        Ok(true)
    }

    pub fn leads(&self) -> Result<Vec<Lead>> {
        let url = join(
            &self.base,
            "/api/orchestration/shell?omitIdleSubagents=1&omitOlderSettled=1",
        )?;
        let mut response = agent()
            .get(url.as_str())
            .header("authorization", format!("DPoP {}", self.token))
            .header("dpop", self.key()?.proof("GET", &url, Some(&self.token)))
            .header("x-t3-orchestration-protocol", "2")
            .call()
            .map_err(unreachable)?;
        check(response.status().as_u16())?;
        read_leads(&self.id, response.body_mut().as_reader()).map_err(unreachable)
    }

    fn ticket(&self) -> Result<String> {
        #[derive(Deserialize)]
        struct Ticket {
            ticket: String,
        }
        let url = join(&self.base, "/api/auth/websocket-ticket/rpc")?;
        let mut response = agent()
            .post(url.as_str())
            .header("authorization", format!("DPoP {}", self.token))
            .header("dpop", self.key()?.proof("POST", &url, Some(&self.token)))
            .send_empty()
            .map_err(unreachable)?;
        check(response.status().as_u16())?;
        let ticket: Ticket = response.body_mut().read_json().map_err(unreachable)?;
        Ok(ticket.ticket)
    }

    fn connect(&self) -> Result<Rpc> {
        let ticket = self.ticket()?;
        let mut url = join(&self.base, "/ws")?;
        // The ticket is bound to this device's key, so opening the socket takes a proof as well.
        let proof = self.key()?.proof("GET", &url, Some(&ticket));
        url.query_pairs_mut()
            .append_pair("wsTicket", &ticket)
            .append_pair("dpop", &proof)
            .append_pair("orchestrationProtocol", "2");
        let host = url.host_str().unwrap_or_default().trim_matches(['[', ']']);
        let port = url.port_or_known_default().unwrap_or(443);
        let mut last = Failure::Unreachable("The server's name has no address.".into());
        for address in (host, port).to_socket_addrs().map_err(unreachable)? {
            match TcpStream::connect_timeout(&address, Duration::from_secs(5)) {
                Ok(stream) => return Rpc::open(&url, stream),
                Err(error) => last = unreachable(error),
            }
        }
        Err(last)
    }

    /// Delivers a message. Safe to repeat: the server answers a command id it knows with the first
    /// outcome, and stores a picture under an id made from the message and its bytes.
    pub fn send(&self, message: &Message, pictures: &[Vec<u8>]) -> Result<()> {
        let mut rpc = self.connect()?;
        let attachments = if pictures.is_empty() {
            json!([])
        } else {
            let uploads: Vec<Value> = message
                .pictures
                .iter()
                .zip(pictures)
                .map(|(picture, bytes)| {
                    json!({
                        "type": "image",
                        "name": picture.name,
                        "mimeType": picture.mime,
                        "sizeBytes": bytes.len(),
                        "dataUrl": format!("data:{};base64,{}", picture.mime, STANDARD.encode(bytes)),
                    })
                })
                .collect();
            let mut stored = rpc.call(
                "assets.persistChatAttachments",
                json!({
                    "threadId": message.thread,
                    "messageId": message.message_id,
                    "attachments": uploads,
                }),
            )?;
            stored["attachments"].take()
        };
        let text = if message.text.trim().is_empty() {
            PICTURES_ONLY.trim_end()
        } else {
            &message.text
        };
        rpc.call(
            "orchestration.dispatchCommand",
            json!({
                "type": "message.dispatch",
                "commandId": message.command_id,
                "createdBy": "user",
                "creationSource": "web",
                "sourceHint": { "channel": "desktop" },
                "threadId": message.thread,
                "messageId": message.message_id,
                "text": text,
                "attachments": attachments,
                "deliveryIntent": "auto",
                "dispatchMode": { "type": "start_immediately" },
            }),
        )?;
        let _ = rpc.socket.close(None);
        Ok(())
    }
}

struct Rpc {
    socket: WebSocket<MaybeTlsStream<TcpStream>>,
    next: u32,
}

impl Rpc {
    fn open(url: &Url, stream: TcpStream) -> Result<Self> {
        let _ = stream.set_nodelay(true);
        let limit = Some(Duration::from_secs(30));
        stream.set_read_timeout(limit).map_err(unreachable)?;
        stream.set_write_timeout(limit).map_err(unreachable)?;
        let address = url.as_str().replacen("http", "ws", 1);
        // The error could quote the address, which holds the ticket.
        let (socket, _) = tungstenite::client_tls(address.as_str(), stream)
            .map_err(|_| Failure::Unreachable("The server closed the connection.".into()))?;
        Ok(Self { socket, next: 1 })
    }

    fn call(&mut self, method: &str, payload: Value) -> Result<Value> {
        let id = self.next.to_string();
        self.next += 1;
        let request = json!({
            "_tag": "Request",
            "id": id,
            "tag": method,
            "payload": payload,
            "headers": [],
        });
        self.socket
            .send(Frame::text(request.to_string()))
            .map_err(unreachable)?;
        loop {
            let frame = match self.socket.read().map_err(unreachable)? {
                Frame::Text(text) => serde_json::from_str::<Value>(&text),
                Frame::Binary(bytes) => serde_json::from_slice(&bytes),
                Frame::Close(_) => {
                    return Err(Failure::Unreachable(
                        "The server closed the connection.".into(),
                    ));
                }
                _ => continue,
            }
            .map_err(unreachable)?;
            let answers = match frame {
                Value::Array(answers) => answers,
                answer => vec![answer],
            };
            for mut answer in answers {
                match answer["_tag"].as_str() {
                    Some("Exit") if answer["requestId"] == id.as_str() => {
                        return read_exit(answer["exit"].take());
                    }
                    Some("Defect" | "ClientProtocolError") => {
                        return Err(Failure::Refused(
                            "The server did not understand this.".into(),
                        ));
                    }
                    _ => {}
                }
            }
        }
    }
}

fn read_exit(mut exit: Value) -> Result<Value> {
    if exit["_tag"] == "Success" {
        return Ok(exit["value"].take());
    }
    let cause = &exit["cause"][0];
    if cause["_tag"] == "Interrupt" {
        return Err(Failure::Unreachable("The server is stopping.".into()));
    }
    let error = &cause["error"];
    if error["_tag"] == "EnvironmentAuthorizationError" {
        return Err(Failure::SignedOut);
    }
    let reason = error["message"].as_str().or(error["detail"].as_str());
    Err(Failure::Refused(
        reason
            .unwrap_or("The server refused the message.")
            .to_owned(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_leads_only() {
        let thread = |id: &str, more: &str| {
            format!(
                r#"{{"id":"{id}","title":"{id}","createdAt":"1970-01-02T00:00:00.500Z",
                "archivedAt":null,"lineage":{{"relationshipToParent":null}}{more}}}"#
            )
        };
        let lead = r#","tags":["fork:lead"]"#;
        let body = format!(
            r#"{{"projects":[],"threads":[{},{},{},{}]}}"#,
            thread("plain", ""),
            thread("lead", lead),
            thread("child", lead).replace("null}", "\"subagent\"}"),
            thread("gone", lead).replace("\"archivedAt\":null", "\"archivedAt\":\"1970\""),
        );
        let leads = read_leads("s", body.as_bytes()).unwrap();
        assert_eq!(leads.len(), 1);
        assert_eq!(leads[0].thread, "lead");
        assert_eq!(leads[0].wrote_at, 86_400_500);
        assert_eq!(iso_ms("2026-12-26T06:33:36.123Z"), 1_798_266_816_123);
    }

    #[test]
    fn only_an_answer_ends_a_message() {
        let failed = |cause: &str| {
            let cause: Value = serde_json::from_str(cause).unwrap();
            read_exit(json!({ "_tag": "Failure", "cause": [cause] })).unwrap_err()
        };
        assert!(matches!(
            failed(r#"{"_tag":"Fail","error":{"_tag":"OrchestrationDispatchCommandError","message":"No."}}"#),
            Failure::Refused(reason) if reason == "No."
        ));
        assert!(matches!(
            failed(r#"{"_tag":"Interrupt"}"#),
            Failure::Unreachable(_)
        ));
    }
}

//! Reads the pairing links T3 Code hands out.
use url::Url;

#[derive(Debug, PartialEq)]
pub struct PairingTarget {
    pub base: Url,
    pub credential: String,
}

fn param(pairs: url::form_urlencoded::Parse, name: &str) -> Option<String> {
    let mut pairs = pairs;
    pairs
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn server_base(mut url: Url) -> Option<Url> {
    let scheme = match url.scheme() {
        "http" | "ws" => "http",
        "https" | "wss" => "https",
        _ => return None,
    };
    if url.scheme() != scheme {
        url = Url::parse(&url.as_str().replacen(url.scheme(), scheme, 1)).ok()?;
    }
    url.host()?;
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    let _ = url.set_username("");
    let _ = url.set_password(None);
    Some(url)
}

/// Takes a server's own link, a hosted one that names the server, or a `t3code://pair` link.
pub fn read_pairing_link(text: &str) -> Option<PairingTarget> {
    let url = Url::parse(text.trim()).ok()?;
    if url.scheme() == "t3code" || url.scheme().starts_with("t3code-") {
        if url.host_str() != Some("pair") {
            return None;
        }
        let inner = param(url.query_pairs(), "pairingUrl")?;
        return (!inner.starts_with("t3code")).then(|| read_pairing_link(&inner))?;
    }
    let hash = url.fragment().unwrap_or_default().to_owned();
    let credential = param(url::form_urlencoded::parse(hash.as_bytes()), "token")
        .or_else(|| param(url.query_pairs(), "token"))?;
    let base = match param(url.query_pairs(), "host") {
        Some(host) if host.contains("://") => Url::parse(&host).ok()?,
        Some(host) => Url::parse(&format!("https://{host}")).ok()?,
        None => url,
    };
    Some(PairingTarget {
        base: server_base(base)?,
        credential,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_form_of_link() {
        let direct = read_pairing_link(" http://127.0.0.1:3773/pair#token=abc ").unwrap();
        assert_eq!(direct.base.as_str(), "http://127.0.0.1:3773/");
        assert_eq!(direct.credential, "abc");

        let hosted =
            read_pairing_link("https://app.example/pair?host=box.example%3A8443&label=x#token=abc")
                .unwrap();
        assert_eq!(hosted.base.as_str(), "https://box.example:8443/");

        // As the settings page copies it: the server's whole address, with a slash at the end.
        let copied = "https://app.example/pair?host=https%3A%2F%2Fbox.example%2F#token=ABC123";
        let copied = read_pairing_link(copied).unwrap();
        assert_eq!(copied.base.as_str(), "https://box.example/");
        assert_eq!(copied.credential, "ABC123");

        let app = read_pairing_link(
            "t3code://pair?pairingUrl=http%3A%2F%2F10.0.0.2%3A1%2Fpair%23token%3Dabc",
        )
        .unwrap();
        assert_eq!(app.base.as_str(), "http://10.0.0.2:1/");

        assert_eq!(read_pairing_link("http://127.0.0.1:3773/pair"), None);
        assert_eq!(read_pairing_link("file:///etc/passwd#token=abc"), None);
    }
}

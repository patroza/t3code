//! The key this device proves itself with. The server binds its sign-in to it, so a stolen token
//! alone is worthless, and the sign-in renews without pairing again.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use p256::ecdsa::{Signature, SigningKey, signature::Signer};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

pub struct DeviceKey(SigningKey);

pub fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("the system has no random numbers");
    bytes
}

/// A random UUID, the shape T3 Code gives its command and message ids.
pub fn new_id() -> String {
    let mut b = random::<16>();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|byte| format!("{byte:02x}")).collect();
    [
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..],
    ]
    .join("-")
}

impl DeviceKey {
    pub fn generate() -> Self {
        loop {
            if let Ok(key) = SigningKey::from_slice(&random::<32>()) {
                return Self(key);
            }
        }
    }

    pub fn from_text(text: &str) -> Option<Self> {
        SigningKey::from_slice(&B64.decode(text).ok()?)
            .ok()
            .map(Self)
    }

    pub fn to_text(&self) -> String {
        B64.encode(self.0.to_bytes())
    }

    /// A proof for one request (RFC 9449).
    pub fn proof(&self, method: &str, url: &Url, token: Option<&str>) -> String {
        let point = self.0.verifying_key().to_sec1_point(false);
        let point = point.as_bytes();
        let mut target = url.clone();
        target.set_query(None);
        target.set_fragment(None);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_secs());
        let header = json!({
            "typ": "dpop+jwt",
            "alg": "ES256",
            "jwk": {
                "kty": "EC",
                "crv": "P-256",
                "x": B64.encode(&point[1..33]),
                "y": B64.encode(&point[33..65]),
            },
        });
        let mut claims = json!({
            "htm": method,
            "htu": target.as_str(),
            "jti": new_id(),
            "iat": now,
        });
        if let Some(token) = token {
            claims["ath"] = B64.encode(Sha256::digest(token.as_bytes())).into();
        }
        let signed = format!(
            "{}.{}",
            B64.encode(header.to_string()),
            B64.encode(claims.to_string())
        );
        let signature: Signature = self.0.sign(signed.as_bytes());
        format!("{signed}.{}", B64.encode(signature.to_bytes()))
    }
}

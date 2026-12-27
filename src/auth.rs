use base64::Engine;
use rand::RngCore;

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 {
        return None;
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push((hi * 16 + lo) as u8);
    }
    Some(out)
}

const N: u8 = 14; // 2^14 = 16384
const R: u32 = 8;
const P: u32 = 1;
const KEY_LEN: usize = 64;

fn scrypt_key(password: &str, salt: &[u8], out: &mut [u8; KEY_LEN]) {
    let params = scrypt::Params::new(N, R, P, KEY_LEN).expect("valid scrypt params");
    scrypt::scrypt(password.as_bytes(), salt, &params, out).expect("scrypt output length");
}

pub fn hash_password(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);
    let mut key = [0u8; KEY_LEN];
    scrypt_key(password, &salt, &mut key);
    format!("{}:{}", hex(&salt), hex(&key))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn verify_password(password: &str, stored: &str) -> bool {
    let Some((salt_hex, key_hex)) = stored.split_once(':') else {
        return false;
    };
    let (Some(salt), Some(expected)) = (unhex(salt_hex), unhex(key_hex)) else {
        return false;
    };
    if salt.is_empty() || expected.len() != KEY_LEN {
        return false;
    }
    let mut actual = [0u8; KEY_LEN];
    scrypt_key(password, &salt, &mut actual);
    constant_time_eq(&expected, &actual)
}

pub fn new_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

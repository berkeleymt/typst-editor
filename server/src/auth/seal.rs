//! AES-256-GCM for values we must read back: refresh tokens and the login-flow cookie.

use aes_gcm::{Aes256Gcm, KeyInit, Nonce, aead::Aead};
use anyhow::{Result, anyhow, ensure};

const NONCE_LEN: usize = 12;

pub fn seal(key: &[u8; 32], plaintext: &[u8]) -> Vec<u8> {
    let nonce: [u8; NONCE_LEN] = rand::random();
    let mut out = nonce.to_vec();
    out.extend(
        Aes256Gcm::new(key.into())
            .encrypt(&Nonce::from(nonce), plaintext)
            .expect("AES-GCM encryption does not fail"),
    );
    out
}

pub fn open(key: &[u8; 32], sealed: &[u8]) -> Result<Vec<u8>> {
    ensure!(sealed.len() > NONCE_LEN, "sealed value too short");
    let (nonce, ciphertext) = sealed.split_at(NONCE_LEN);
    let nonce: [u8; NONCE_LEN] = nonce.try_into().expect("split at NONCE_LEN");
    Aes256Gcm::new(key.into())
        .decrypt(&Nonce::from(nonce), ciphertext)
        .map_err(|_| anyhow!("sealed value did not open"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_rejects_tampering() {
        let key = [7; 32];
        let mut sealed = seal(&key, b"refresh-token");
        assert_eq!(open(&key, &sealed).unwrap(), b"refresh-token");
        assert!(open(&[8; 32], &sealed).is_err());
        *sealed.last_mut().unwrap() ^= 1;
        assert!(open(&key, &sealed).is_err());
    }
}

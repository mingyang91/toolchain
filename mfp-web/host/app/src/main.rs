use anyhow::{Context, Result, bail, ensure};
use base64::engine::general_purpose::STANDARD as B64;
use serde::{Deserialize, Serialize};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    io::{Read, Write},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
mod compare;
mod extract;
mod files;
mod input;
mod review;
mod store;
mod web;
fn sha(b: &[u8]) -> String {
    format!("{:x}", Sha256::digest(b))
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}
fn key() -> String {
    let mut b = [0u8; 16];
    unsafe { libc::arc4random_buf(b.as_mut_ptr().cast(), 16) };
    format!("{:032x}", u128::from_ne_bytes(b))
}
fn field<'a>(v: &'a V, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.is_empty() && s.len() <= 1024)
        .context("field")
}
fn num(v: &V, k: &str) -> Result<u64> {
    v[k].as_u64().context("number")
}
struct Guard {
    cancel: Arc<AtomicBool>,
    end: Instant,
}
impl Guard {
    fn check(&self) -> Result<()> {
        ensure!(!self.cancel.load(Ordering::Relaxed), "cancelled");
        ensure!(Instant::now() < self.end, "timeout");
        Ok(())
    }
}
mod host;
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    if let Err(err) = host::run() {
        eprintln!("MFP read-only: {}", code(&err));
        std::process::exit(1)
    }
}
fn code(err: &anyhow::Error) -> String {
    let message = err.to_string();
    if message.len() <= 40 && message.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
        message
    } else {
        "decode".into()
    }
}

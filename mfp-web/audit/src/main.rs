//! Offline prep only. Recover an in-memory copy, preserve every logical
//! row, compare the result after reopening with the read-only API.
//! Usage: run in the directory that holds a 0400 index.redb, pass the
//! path of EXPECT.json, and the verified copy is written to clean.redb.
use anyhow::{Context, Result, ensure};
use redb::{
    Database, MultimapTableDefinition, ReadOnlyDatabase, ReadableDatabase, ReadableMultimapTable,
    ReadableTable, StorageBackend, TableDefinition, backends::InMemoryBackend,
};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    sync::Arc,
};
#[derive(Clone, Debug)]
struct Mem(Arc<InMemoryBackend>);
impl StorageBackend for Mem {
    fn len(&self) -> io::Result<u64> {
        self.0.len()
    }
    fn read(&self, offset: u64, out: &mut [u8]) -> io::Result<()> {
        self.0.read(offset, out)
    }
    fn set_len(&self, len: u64) -> io::Result<()> {
        self.0.set_len(len)
    }
    fn sync_data(&self) -> io::Result<()> {
        Ok(())
    }
    fn write(&self, offset: u64, b: &[u8]) -> io::Result<()> {
        self.0.write(offset, b)
    }
}
const DATA: TableDefinition<&str, &[u8]> = TableDefinition::new("data");
const ROWS: TableDefinition<&str, &[u8]> = TableDefinition::new("rows");
const AUDIO: MultimapTableDefinition<u32, u64> = MultimapTableDefinition::new("audio");
/// Expected values of one snapshot, taken from an independent handoff
/// record. EXPECT.json holds files, contents, edges, cursor, the
/// committed, ready and failed event counts, direct file relations and
/// the registered root names.
struct Expect {
    rows: [usize; 3],
    cursor: u64,
    phases: [usize; 3],
    direct: usize,
    roots: Vec<String>,
}
impl Expect {
    fn load(path: &Path) -> Result<Self> {
        let v: V = serde_json::from_slice(&fs::read(path).context("expect")?).context("expect")?;
        let n = |k: &str| v[k].as_u64().map(|x| x as usize).context("expect");
        let roots = v["roots"]
            .as_array()
            .context("expect")?
            .iter()
            .map(|r| r.as_str().map(str::to_owned).context("expect"))
            .collect::<Result<Vec<_>>>()?;
        ensure!(!roots.is_empty(), "expect");
        Ok(Self {
            rows: [n("files")?, n("contents")?, n("edges")?],
            cursor: n("cursor")? as u64,
            phases: [n("committed")?, n("ready")?, n("failed")?],
            direct: n("direct")?,
            roots,
        })
    }
}
fn audit(db: &impl ReadableDatabase, x: &Expect) -> Result<[u8; 32]> {
    let tx = db.begin_read()?;
    let data = tx.open_table(DATA)?;
    let rows = tx.open_table(ROWS)?;
    let audio = tx.open_multimap_table(AUDIO)?;
    let meta: V = serde_json::from_slice(data.get("catalog")?.context("catalog")?.value())?;
    ensure!(
        meta["counts"] == json!(x.rows)
            && meta["cursor"] == x.cursor
            && meta["pending"] == json!([])
            && meta["progress"] == json!({}),
        "counts"
    );
    let mut h = Sha256::new();
    let mut phases = [0, 0, 0];
    for i in 1..=x.cursor {
        let ev: V = serde_json::from_slice(
            data.get(format!("e{i}").as_str())?
                .context("event")?
                .value(),
        )?;
        ensure!(
            ev["cursor"] == i && ev["library"] == meta["library"],
            "events"
        );
        let j = match ev["phase"].as_str() {
            Some("committed") => 0,
            Some("ready") => 1,
            Some("failed") => 2,
            _ => anyhow::bail!("phase"),
        };
        phases[j] += 1;
    }
    ensure!(
        phases == x.phases && data.get(format!("e{}", x.cursor + 1).as_str())?.is_none(),
        "event counts"
    );
    let mut multiplicity = std::collections::BTreeMap::<String, usize>::new();
    let mut edges = Vec::new();
    let mut seen = [0, 0, 0];
    for (tag, table) in [(0, &data), (1, &rows)] {
        for pair in table.iter()? {
            let (key, b) = pair?;
            let k = key.value();
            let v = b.value();
            h.update([tag]);
            h.update((k.len() as u64).to_le_bytes());
            h.update(k.as_bytes());
            h.update((v.len() as u64).to_le_bytes());
            h.update(v);
            if tag == 1
                || k.len() == 64 && k.bytes().all(|c| c.is_ascii_hexdigit())
                || k.starts_with("orb:")
            {
                let (fields, hash) = v
                    .split_at_checked(v.len().checked_sub(32).context("short")?)
                    .context("truncated")?;
                ensure!(
                    Sha256::new()
                        .chain_update(k.as_bytes())
                        .chain_update([0])
                        .chain_update(fields)
                        .finalize()
                        .as_slice()
                        == hash,
                    "checksum"
                );
                if tag == 1 {
                    let j = match k.as_bytes()[0] {
                        b'f' => 0,
                        b'c' => 1,
                        b'e' => 2,
                        _ => anyhow::bail!("key"),
                    };
                    if j == 2 {
                        edges.push(k[1..].to_owned());
                    }
                    if j == 0 {
                        let r: V = serde_json::from_slice(fields)?;
                        *multiplicity
                            .entry(r["content"].as_str().context("scope")?.to_owned())
                            .or_default() += 1;
                        ensure!(
                            r["state"] == "ready"
                                && r["eligible"] == false
                                && r["materialized"] == true
                                && r["root"]
                                    .as_str()
                                    .is_some_and(|root| x.roots.iter().any(|n| n == root)),
                            "scope"
                        );
                    }
                    seen[j] += 1;
                }
            }
        }
    }
    ensure!(seen == x.rows, "row counts");
    let mut direct = 0;
    for edge in edges {
        let (x, y) = edge.split_once(':').context("edge")?;
        let a = *multiplicity.get(x).context("content")?;
        let b = *multiplicity.get(y).context("content")?;
        direct += if x == y { a * (a - 1) / 2 } else { a * b };
    }
    ensure!(
        direct == x.direct && multiplicity.len() == x.rows[1],
        "direct"
    );
    for row in audio.iter()? {
        let (key, values) = row?;
        for value in values {
            h.update([2]);
            h.update(key.value().to_le_bytes());
            h.update(value?.value().to_le_bytes());
        }
    }
    Ok(h.finalize().into())
}
fn go() -> Result<()> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    ensure!(args.len() == 1, "expect");
    let x = Expect::load(Path::new(&args[0]))?;
    let input = Path::new("index.redb");
    let output = Path::new("clean.redb");
    let meta = input.symlink_metadata()?;
    ensure!(
        meta.is_file()
            && meta.mode() & 0o777 == 0o400
            && meta.nlink() == 1
            && meta.len() > 0
            && !output.exists(),
        "input"
    );
    let mut buf = vec![0; 1 << 20];
    let mem = Mem(Arc::new(InMemoryBackend::new()));
    mem.set_len(meta.len())?;
    let mut f = fs::File::open(input)?;
    let mut at = 0;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        mem.write(at, &buf[..n])?;
        at += n as u64;
    }
    ensure!(at == meta.len(), "size");
    let logical = {
        let mut db = Database::builder().create_with_backend(mem.clone())?;
        eprintln!("In-memory recovery completed.");
        let before = audit(&db, &x)?;
        eprintln!("Logical row checks passed.");
        let _ = db.check_integrity()?;
        ensure!(audit(&db, &x)? == before, "post-check mismatch");
        before
    };
    let mut dst = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o400)
        .open(output)?;
    let len = mem.len()?;
    at = 0;
    while at < len {
        let n = (len - at).min(buf.len() as u64) as usize;
        mem.read(at, &mut buf[..n])?;
        dst.write_all(&buf[..n])?;
        at += n as u64;
    }
    dst.sync_all()?;
    drop(dst);
    let check = ReadOnlyDatabase::open(output)?;
    ensure!(audit(&check, &x)? == logical, "reopen");
    println!(
        "Verified readonly {} files, {} unique, {} edges, 0 unmaterialized, 0 pending, 0 eligible, {} contiguous events ({} committed, {} ready, {} failed). All three tables unchanged.",
        x.rows[0], x.rows[1], x.direct, x.cursor, x.phases[0], x.phases[1], x.phases[2]
    );
    Ok(())
}
fn main() {
    std::panic::set_hook(Box::new(|_| {}));
    if let Err(e) = go() {
        let m = e.to_string();
        let category = match m.as_str() {
            "catalog"
            | "counts"
            | "event"
            | "phase"
            | "events"
            | "event counts"
            | "checksum"
            | "scope"
            | "row counts"
            | "direct"
            | "post-check mismatch"
            | "reopen"
            | "input"
            | "expect"
            | "size" => m.as_str(),
            _ => "storage",
        };
        eprintln!("Checkpoint validation failed: {category}");
        std::process::exit(1)
    }
}

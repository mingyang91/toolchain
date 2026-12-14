use super::*;
use md5::Md5;
use sha1::Sha1;
use std::{
    io::Seek,
    os::macos::fs::MetadataExt as Mac,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
};
pub fn verify_dir(dir: &Path) -> Result<()> {
    let m = fs::symlink_metadata(dir)?;
    ensure!(
        m.is_dir() && m.mode() & 0o077 == 0 && m.uid() == unsafe { libc::getuid() },
        "private"
    );
    Ok(())
}
pub fn directory_id(dir: &Path) -> Result<V> {
    let m = fs::symlink_metadata(dir)?;
    ensure!(m.is_dir() && m.st_flags() & 0x40000000 == 0, "root");
    Ok(json!([m.dev(), m.ino()]))
}
pub fn stamp(m: &fs::Metadata) -> Result<V> {
    ensure!(m.is_file() && m.mode() & 0o444 != 0, "denied");
    ensure!(m.st_flags() & 0x40000000 == 0, "dataless");
    Ok(json!([
        m.dev(),
        m.ino(),
        m.size(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec(),
        m.nlink()
    ]))
}
pub fn open(cfg: &V, v: &V, write: bool) -> Result<(fs::File, V)> {
    ensure!(v["materialized"] == true, "unmaterialized");
    ensure!(v["root"].is_null() || v["root"].is_string(), "root");
    let name = v["root"].as_str().unwrap_or("default");
    let base = &cfg["roots"][name];
    ensure!(!write || base["query_only"] != true, "query_only");
    let root = Path::new(field(base, "dir")?);
    let rel = field(v, "rel")?;
    ensure!(
        !rel.contains(':') && rel.split('/').all(|s| !matches!(s, "" | "." | "..")),
        "outside"
    );
    let mut p = root.to_owned();
    for part in rel.split('/') {
        p.push(part);
        let m = fs::symlink_metadata(&p).context("missing")?;
        ensure!(
            !m.is_symlink() && m.st_flags() & 0x40000000 == 0,
            "dataless"
        );
    }
    let expected = stamp(&fs::symlink_metadata(&p)?)?;
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x20000000 | libc::O_NONBLOCK)
        .open(&p)
        .context("denied")?;
    let actual = stamp(&f.metadata()?)?;
    ensure!(actual == expected, "changed");
    Ok((f, actual))
}
pub fn hash(f: &mut fs::File, g: &Guard) -> Result<V> {
    f.rewind()?;
    let mut sha256 = Sha256::new();
    let mut sha1 = Sha1::new();
    let mut md5 = Md5::new();
    const N: usize = 262144;
    let mut start = Sha256::new();
    let mut end = Sha256::new();
    let mut buf = vec![0; 1024 * 1024];
    let mut size = 0;
    let last = (f.metadata()?.len() as usize).saturating_sub(N);
    loop {
        g.check()?;
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        let b = &buf[..n];
        sha256.update(b);
        sha1.update(b);
        md5.update(b);
        start.update(&b[..N.saturating_sub(size).min(n)]);
        end.update(&b[last.saturating_sub(size).min(n)..]);
        size += n;
    }
    ensure!(size > 0, "empty");
    Ok(
        json!({"size":size,"sha256":format!("{:x}",sha256.finalize()),"sha1":format!("{:x}",sha1.finalize()),"md5":format!("{:x}",md5.finalize()),"head":format!("{:x}",start.finalize()),"tail":format!("{:x}",end.finalize())}),
    )
}
pub fn recheck(cfg: &V, row: &V, g: &Guard) -> Result<fs::File> {
    let (mut f, s) = open(cfg, row, true)?;
    ensure!(
        row["stamp"] == s
            && hash(&mut f, g)?["sha256"] == row["content"]
            && stamp(&f.metadata()?)? == s,
        "changed"
    );
    Ok(f)
}
pub fn writable(row: &V) -> bool {
    row["state"] == "ready"
        && row["eligible"] == true
        && row["class"] == "local"
        && row["materialized"] == true
        && row["stamp"][7] == 1
}
fn source_id(s: &V) -> Result<String> {
    let keys = ["provider", "kind", "scope", "key"]
        .iter()
        .map(|k| field(s, k))
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        keys.iter().all(|x| x.len() <= 256 && !x.contains("://")),
        "source"
    );
    Ok(sha(&serde_json::to_vec(&keys)?))
}
fn validate_digest(d: &V) -> Result<()> {
    if d.is_null() {
        return Ok(());
    }
    let n = match field(d, "alg")? {
        "md5" => 32,
        "sha1" => 40,
        "sha256" => 64,
        _ => bail!("algorithm"),
    };
    hex(d, "hex", n)
}
fn hex(v: &V, k: &str, n: usize) -> Result<()> {
    let s = field(v, k)?;
    ensure!(
        s.len() == n
            && s.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "hex"
    );
    Ok(())
}
fn check_parts(v: &V) -> Result<()> {
    validate_digest(&v["digest"])?;
    ensure!(v["size"].is_null() || v["size"].is_u64(), "size");
    for k in ["head", "tail"] {
        if !v[k].is_null() {
            hex(v, k, 64)?;
            ensure!(num(v, "size")? > 0, "size")
        }
    }
    ensure!(v["tail"].is_null() || !v["head"].is_null(), "head");
    Ok(())
}
pub fn sources(v: &V) -> Result<Vec<V>> {
    let mut result = Vec::new();
    let mut list = if v["sources"].is_null() {
        vec![]
    } else {
        v["sources"].as_array().context("sources")?.clone()
    };
    if !v["source"].is_null() {
        list.push(v["source"].clone())
    }
    ensure!(list.len() <= 32, "sources");
    for s in list {
        let id = source_id(&s)?;
        check_parts(&s)?;
        ensure!(s["digests"].is_null() || s["digests"].is_array(), "digests");
        let mut ds = s["digests"].as_array().cloned().unwrap_or_default();
        if !s["digest"].is_null() {
            ds.push(s["digest"].clone())
        }
        for d in &mut ds {
            ensure!(d.is_object(), "digest");
            validate_digest(d)?;
            *d = json!({"alg":d["alg"],"hex":d["hex"],"whole":d["whole"]==true});
        }
        let mut coverage = s["coverage"].clone();
        if !s["coverage"].is_null() {
            for x in coverage.as_array_mut().context("coverage")? {
                *x = json!({"source":x["source"],"product":x["product"]});
                for side in ["source", "product"] {
                    let a = x[side].as_array().context("coverage")?;
                    ensure!(
                        a.len() == 2
                            && a[0].as_u64().context("coverage")?
                                < a[1].as_u64().context("coverage")?,
                        "coverage"
                    )
                }
            }
        }
        result.push(json!({"id":id,"size":s["size"],"head":s["head"],"tail":s["tail"],"digests":ds,"coverage":coverage}))
    }
    Ok(result)
}
fn parts(v: &V, data: &V) -> Option<&'static str> {
    if v["size"].is_u64()
        && v["size"] == data["size"]
        && v["head"].is_string()
        && v["head"] == data["head"]
    {
        Some(if v["tail"].is_string() && v["tail"] == data["tail"] {
            "ends"
        } else {
            "head"
        })
    } else {
        None
    }
}
pub fn lookup(v: &V, files: &BTreeMap<String, V>, contents: &BTreeMap<String, V>) -> Result<V> {
    check_parts(v)?;
    let wanted = sources(v)?;
    let d = &v["digest"];
    let alg = d["alg"].as_str().unwrap_or("");
    let mut hits = Vec::new();
    for (id, row) in files {
        if row["state"] == "withdrawn" {
            continue;
        }
        let data = row["content"]
            .as_str()
            .and_then(|k| contents.get(k))
            .unwrap_or(&V::Null);
        let mut ev = BTreeSet::new();
        if let Some(e) = parts(v, data) {
            ev.insert(e);
        }
        if d["whole"] == true
            && d["hex"] == data[alg]
            && (v["size"].is_null() || v["size"] == data["size"])
        {
            ev.insert("whole");
        }
        let mut matches = Vec::new();
        for s in row["sources"].as_array().into_iter().flatten() {
            let mut se = Vec::new();
            if wanted.iter().any(|a| a["id"] == s["id"]) {
                se.push("source")
            }
            if let Some(p) = parts(v, s) {
                se.push(if p == "head" {
                    "source_head"
                } else {
                    "source_ends"
                })
            }
            if d["whole"] == true
                && (s["size"].is_null() || v["size"].is_null() || s["size"] == v["size"])
                && s["digests"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|a| a["whole"] == true && a["alg"] == d["alg"] && a["hex"] == d["hex"])
            {
                se.push("source_whole")
            }
            if !se.is_empty() {
                ev.extend(se.iter().copied());
                matches.push(json!({"evidence":se,"coverage":s["coverage"],"size":s["size"]}))
            }
        }
        if !ev.is_empty() {
            hits.push(json!({"file":id,"evidence":ev,"coverage":matches.first().map(|m|&m["coverage"]),"sources":matches,"meta":data["meta"],"state":row["state"]}))
        }
    }
    Ok(json!({"hits":hits}))
}

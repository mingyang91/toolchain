//! Separately registered Native Messaging adapter. Never forward a general
//! command, a local credential, an archive filename or a stable catalog ID.
use super::*;
use std::io;
use std::os::unix::{
    fs::{MetadataExt, OpenOptionsExt},
    io::{AsFd, AsRawFd},
};

fn keys(v: &V, names: &[&str]) -> Result<()> {
    ensure!(
        v.as_object()
            .is_some_and(|m| m.keys().all(|k| names.contains(&k.as_str()))),
        "denied"
    );
    Ok(())
}
fn project(v: &V, names: &str) -> V {
    let mut out = json!({});
    for k in names.split_whitespace() {
        if let Some(x) = v.get(k) {
            out[k] = x.clone();
        }
    }
    out
}
fn hex(v: &V, k: &str, n: usize) -> Result<()> {
    let s = field(v, k)?;
    ensure!(
        s.len() == n
            && s.bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        "denied"
    );
    Ok(())
}
fn windows(v: &V) -> Result<()> {
    let m = &v["meter"];
    keys(m, &["bytes", "requests"])?;
    ensure!(num(m, "bytes")? == 0 && num(m, "requests")? == 0, "limit");
    let list = v["windows"].as_array().context("windows")?;
    ensure!(list.len() == 1, "windows");
    let mut n = 0u64;
    for w in list {
        keys(w, &["origin_ms", "bytes", "track", "valid", "time_base"])?;
        ensure!(
            matches!(field(w, "track")?, "image" | "video")
                && w["origin_ms"].is_i64()
                && w["time_base"] == json!([1, 1000])
                && w["valid"]
                    .as_array()
                    .is_some_and(|a| a.len() == 2 && a.iter().all(V::is_u64)),
            "windows"
        );
        n = n.checked_add(num(w, "bytes")?).context("limit")?;
    }
    // Remuxing can repeat init segments or preroll. Network meter and
    // the actual assembled input are bounded independently.
    ensure!((1..=16 * 1024 * 1024).contains(&n), "limit");
    Ok(())
}
fn low(row: &V, t: &Ticket, lib: &V, file: &V) -> Option<V> {
    let size = row["source_bytes"].as_u64()?;
    let ms = row["source_duration_ms"].as_u64()?;
    if !lib.is_string()
        || row["library"] != *lib
        || row["file"] != t.file
        || !file["token"].is_string()
        || row["token"] != file["token"]
        || file["file"] != t.file
        || file["state"] != "ready"
        || file["materialized"] != true
        || hex(row, "archive_sha256", 64).is_err()
        || row["source_sha256"] != row["archive_sha256"]
        || row["archive_sha256"] != file["content"]
        || row["below_2mbps"] != true
        || row["low_quality_archive"] != true
        || row["source_width"] != t.meta["width"]
        || row["source_height"] != t.meta["height"]
        || row["source_video_codec"] != t.meta["codec"]
        || row["publication_state"] != "uploaded"
        || row["archive_mode"] != "original_bytes"
        || row["byte_equal_verified"] != true
        || size == 0
        || ms == 0
        || size != file["stamp"][2].as_u64()?
        || size != t.meta["size"].as_u64()?
        || ms != t.meta["duration_ms"].as_u64()?
    {
        return None;
    }
    let bits = u128::from(size) * 8000;
    if bits >= u128::from(ms) * 2_000_000 {
        return None;
    }
    let avg = (bits / u128::from(ms)) as u64;
    if avg == 0 || row["source_avg_total_bitrate_bps"] != avg {
        return None;
    }
    Some(json!({"original_bytes":true,"avg_bps":avg,"duration_ms":ms}))
}
fn receipt(state: &Path, t: &Ticket, checked: &V) -> Option<V> {
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(state.join("web-receipts.jsonl"))
        .ok()?;
    let m = f.metadata().ok()?;
    if !m.is_file()
        || m.uid() != unsafe { libc::getuid() }
        || m.mode() & 0o077 != 0
        || m.nlink() != 1
        || m.len() > 8 << 20
    {
        return None;
    }
    let mut bytes = Vec::new();
    f.take((8 << 20) + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() != m.len() as usize {
        return None;
    }
    let mut matched = None;
    for line in std::str::from_utf8(&bytes).ok()?.lines() {
        let rec: V = serde_json::from_str(line).ok()?;
        if rec["library"] == checked["library"] && rec["file"] == t.file {
            if matched.is_some() {
                return None;
            }
            matched = Some(rec);
        }
    }
    low(&matched?, t, &checked["library"], &checked["files"][0])
}

#[derive(Clone)]
struct Ticket {
    raw: String,
    file: String,
    rev: String,
    meta: V,
    frames: usize,
    relation: V,
    created: Instant,
}
struct Pending {
    op: String,
    ticket: Option<String>,
    job: V,
}
struct Web {
    salt: String,
    ready: bool,
    stopped: bool,
    active: Option<String>,
    tickets: BTreeMap<String, Ticket>,
    pending: BTreeMap<String, Pending>,
}
impl Web {
    fn new() -> Self {
        Self {
            salt: key(),
            ready: false,
            stopped: false,
            active: None,
            tickets: BTreeMap::new(),
            pending: BTreeMap::new(),
        }
    }
    fn alias(&self, id: &str) -> String {
        format!("w{}", &sha(format!("{}:{id}", self.salt).as_bytes())[..24])
    }
    fn request(&mut self, _state: &Path, mut v: V) -> Result<V> {
        let op = field(&v, "op")?.to_owned();
        let id = field(&v, "id")?.to_owned();
        ensure!(
            !self.stopped
                && v["v"] == 2
                && id.len() <= 128
                && !self.pending.contains_key(&id)
                && self.pending.len() < 32,
            "protocol"
        );
        ensure!(
            if op == "hello" {
                !self.ready && self.pending.is_empty()
            } else {
                self.ready
            },
            "hello"
        );
        let args: &[&str] = match op.as_str() {
            "hello" | "revoke" => &[],

            "begin" => &["job", "windows", "meter"],
            "chunk" => &["job", "window", "seq", "data"],
            "finish" | "cancel" => &["job"],
            "check" => &["ticket", "revision"],
            "preview" => &["ticket", "revision", "side", "frame"],
            _ => bail!("denied"),
        };
        for k in v.as_object().context("protocol")?.keys() {
            ensure!(
                matches!(k.as_str(), "v" | "id" | "op" | "timeout_ms")
                    || args.contains(&k.as_str()),
                "denied"
            );
        }
        if let Some(ms) = v.get("timeout_ms") {
            ensure!(
                ms.as_u64().is_some_and(|x| (1..=60000).contains(&x)),
                "timeout"
            );
        }
        v["timeout_ms"] = json!(v["timeout_ms"].as_u64().unwrap_or(45000));
        let mut p = Pending {
            op: op.clone(),
            ticket: None,
            job: v["job"].clone(),
        };
        match op.as_str() {
            "begin" => {
                windows(&v)?;
                v["audio"] = json!(false);
                let job = field(&v, "job")?;
                ensure!(
                    job.len() <= 128
                        && self.active.is_none()
                        && !self.pending.values().any(|p| p.job == job),
                    "busy"
                );
                self.active = Some(job.to_owned());
            }
            "chunk" | "finish" | "cancel" => {
                let job = field(&v, "job")?;
                ensure!(self.active.as_deref() == Some(job), "job");
                if op == "chunk" {
                    num(&v, "window")?;
                    num(&v, "seq")?;
                    ensure!(v["data"].is_string(), "data");
                }
                if op == "cancel" {
                    self.active = None;
                    self.tickets.clear();
                }
            }
            "check" | "preview" => {
                let external = field(&v, "ticket")?.to_owned();
                let t = self.tickets.get(&external).context("expired")?;
                ensure!(
                    t.created.elapsed().as_secs() < 120
                        && field(&v, "revision")? == self.alias(&t.rev),
                    "stale"
                );
                if op == "preview" {
                    ensure!(
                        v["side"] == "b" && num(&v, "frame")? < t.frames as u64,
                        "denied"
                    );
                }
                v["ticket"] = json!(t.raw);
                v["revision"] = json!(t.rev);
                p.ticket = Some(external);
            }
            "revoke" => {
                self.tickets.clear();
                self.stopped = true;
            }
            _ => {}
        }
        self.pending.insert(id, p);
        Ok(v)
    }
    fn result(&mut self, state: &Path, r: &V) -> Result<V> {
        let p = self.pending.remove(field(r, "id")?).context("protocol")?;
        ensure!(
            r["v"] == 2 && (!self.stopped || p.op == "revoke"),
            "cancelled"
        );
        let ok = r["ok"] == true;
        if !p.job.is_null() {
            ensure!(
                p.op == "cancel" || self.active.as_deref() == p.job.as_str(),
                "cancelled"
            );
            if p.op != "cancel" && (!ok || p.op == "finish") {
                self.active = None;
            }
        }
        if !ok {
            bail!("{}", field(r, "error")?)
        }
        let v = &r["result"];
        match p.op.as_str() {
            "hello" => {
                self.ready = v["ready"] == true && v["protocol"] == 2;
                Ok(project(v, "ready protocol max_frame"))
            }
            "begin" | "chunk" | "cancel" | "revoke" => Ok(project(v, "job cancelled clear")),
            "finish" => {
                let mut out = project(
                    v,
                    "status identity meter received visual_windows unavailable_windows audio_unavailable_windows",
                );
                let rev = field(v, "revision")?;
                out["revision"] = json!(self.alias(rev));
                let count = num(v, "competition")?;
                let observations = v["signals"].as_array().context("protocol")?;
                ensure!(
                    observations.len() <= 12 && observations.len() as u64 <= count,
                    "limit"
                );
                let mut rows = Vec::new();
                for item in observations {
                    let mut signal = project(
                        item,
                        "span direction rate offset support ambiguous unverified",
                    );
                    signal["key"] =
                        json!(self.alias(&format!("content/{rev}/{}", field(item, "subject")?)));
                    rows.push(signal);
                }
                out["competition"] = json!(count);
                out["signals"] = json!(rows);
                out["truncated"] = json!(count > observations.len() as u64);
                out["meta"] = project(&v["meta"], "samples cached width height codec fps bitrate");
                self.tickets
                    .retain(|_, t| t.rev == rev && t.created.elapsed().as_secs() < 120);
                let mut hits = Vec::new();
                for x in v["hits"].as_array().context("hits")? {
                    let mut row = project(
                        x,
                        "state relation accepted pdq sscd routes segments ambiguity ambiguous still audio coverage_q gaps gaps_r frames jpeg_reconstruction",
                    );
                    let file = field(x, "b")?;
                    row["b"] = json!(self.alias(file));
                    let meta = project(
                        &x["right"],
                        "width height codec size duration_ms bitrate fps",
                    );
                    row["right"] = meta.clone();
                    if v["status"] == "matched"
                        && x["accepted"] == true
                        && x["state"] == "ready"
                        && x["still"].is_null()
                        && x["ambiguity"].is_null()
                        && x["ambiguous"].as_array().is_some_and(Vec::is_empty)
                        && let (Some(raw), Some(frames)) =
                            (x["ticket"].as_str(), x["frames"].as_array())
                        && !frames.is_empty()
                        && frames.len() <= 3
                    {
                        let id = key();
                        if self.tickets.len() >= 96 {
                            self.tickets.pop_first();
                        }
                        self.tickets.insert(
                            id.clone(),
                            Ticket {
                                raw: raw.into(),
                                file: file.into(),
                                rev: rev.into(),
                                meta,
                                frames: frames.len(),
                                relation: x["relation"].clone(),
                                created: Instant::now(),
                            },
                        );
                        row["ticket"] = json!(id);
                    }
                    hits.push(row);
                }
                out["hits"] = V::Array(hits);
                Ok(out)
            }
            "preview" | "check" => {
                let t = self
                    .tickets
                    .get(&p.ticket.context("expired")?)
                    .context("expired")?;
                ensure!(t.created.elapsed().as_secs() < 120, "expired");
                if p.op == "preview" {
                    return Ok(project(v, "ms jpeg"));
                }
                ensure!(
                    v["valid"] == true
                        && v["revision"] == t.rev
                        && v["b"] == t.file
                        && v["a"].is_null()
                        && v["relation"] == t.relation,
                    "stale"
                );
                Ok(
                    json!({"valid":true,"b":self.alias(&t.file),"a":null,"relation":t.relation,
                    "revision":self.alias(&t.rev),"low":receipt(state,t,v)}),
                )
            }
            _ => bail!("denied"),
        }
    }
}

fn answer(id: &V, result: Result<V>) -> Result<()> {
    let failure = |s: &str| json!({"v":2,"id":id,"ok":false,"error":s,"clear":true});
    let packet = match result {
        Ok(out) => json!({"v":2,"id":id,"ok":true,"result":out}),
        Err(e) => failure(&code(&e)),
    };
    let mut b = serde_json::to_vec(&packet)?;
    if b.len() > 524284 {
        b = serde_json::to_vec(&failure("limit"))?;
    }
    host::send(&mut io::stdout().lock(), &b)
}

// Poll both descriptors so cancel and disconnect also interrupt inference.
// No buffered input: a second complete Chrome frame may already be waiting.
pub fn native(state: &Path, engine: Arc<store::Engine>) -> Result<()> {
    let mut input = fs::File::from(io::stdin().as_fd().try_clone_to_owned()?);
    let mut conn = host::companion(engine)?;
    conn.set_write_timeout(Some(Duration::from_secs(10)))?;
    let mut web = Web::new();
    let poll = |fd| libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let mut fds = [poll(input.as_raw_fd()), poll(conn.as_raw_fd())];
    loop {
        let count = unsafe { libc::poll(fds.as_mut_ptr(), 2, 150000) };
        if count < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
            continue;
        }
        if count <= 0 {
            break;
        }
        if fds[0].revents != 0 {
            if fds[0].revents & libc::POLLIN == 0 {
                break;
            }
            let packet = match host::frame(&mut input) {
                Ok(b) => b,
                Err(e)
                    if e.downcast_ref::<io::Error>()
                        .is_some_and(|x| x.kind() == io::ErrorKind::UnexpectedEof) =>
                {
                    break;
                }
                Err(e) => return Err(e),
            };
            let req: V = serde_json::from_slice(&packet)?;
            let id = field(&req, "id")?.to_owned();
            ensure!(id.len() <= 128, "id");
            match web.request(state, req) {
                Ok(v) => host::send(&mut conn, &serde_json::to_vec(&v)?)?,
                Err(e) => answer(&json!(id), Err(e))?,
            }
        }
        if fds[1].revents != 0 {
            if fds[1].revents & libc::POLLIN == 0 {
                break;
            }
            let r: V = serde_json::from_slice(&host::frame(&mut conn)?)?;
            let done = web.stopped
                && web
                    .pending
                    .get(field(&r, "id")?)
                    .is_some_and(|p| p.op == "revoke");
            let result = web.result(state, &r);
            if result.as_ref().is_err_and(|e| code(e) != "unbound") {
                web.tickets.clear();
            }
            answer(&r["id"], result)?;
            if done {
                break;
            }
        }
    }
    Ok(())
}

#[test]
fn require_verified_original_below_threshold() {
    let t = Ticket {
        raw: key(),
        file: "A".into(),
        rev: key(),
        meta: json!({"size":249999,"duration_ms":1000,"height":180,"width":320,"codec":"h264"}),
        frames: 2,
        relation: json!("partial"),
        created: Instant::now(),
    };
    let content = sha(b"example");
    let mut f = json!({"file":"A","state":"ready","materialized":true,"stamp":[0,0,249999],"content":content,"token":"T"});
    let mut row = json!({"file":"A","library":"L","token":"T","source_sha256":content,"archive_sha256":content,
        "archive_mode":"original_bytes","publication_state":"uploaded","source_duration_ms":1000,"source_bytes":249999,
        "source_width":320,"source_height":180,"source_video_codec":"h264","source_avg_total_bitrate_bps":1999992,
        "below_2mbps":true,"low_quality_archive":true,"byte_equal_verified":true});
    assert!(low(&row, &t, &json!("L"), &f).is_some());
    for k in row.as_object().unwrap().keys() {
        let mut bad = row.clone();
        bad[k] = V::Null;
        assert!(low(&bad, &t, &json!("L"), &f).is_none(), "{k}");
    }
    let mut t = t;
    for size in [250000_u64, 250001] {
        t.meta["size"] = json!(size);
        f["stamp"][2] = json!(size);
        row["source_bytes"] = json!(size);
        row["source_avg_total_bitrate_bps"] = json!(size * 8);
        assert!(low(&row, &t, &json!("L"), &f).is_none());
    }
}
#[test]
fn web_scope_and_limits() {
    let mut w = Web::new();
    let root = Path::new(".");
    let mut v = json!({"v":2,"id":"1","op":"lookup","head":sha(b"a"),"size":500000});
    assert!(w.request(root, v.clone()).is_err());
    w.request(root, json!({"v":2,"id":"0","op":"hello"}))
        .unwrap();
    let a=w.result(root,&json!({"v":2,"ok":true,"id":"0","result":{"protocol":2,"ready":true,"library":"private"}})).unwrap();
    assert!(w.ready && a.get("library").is_none());
    for op in [
        "groups",
        "put",
        "query",
        "preflight",
        "offer",
        "status",
        "withdraw",
        "events",
        "resume",
        "inspect",
    ] {
        assert!(w.request(root, json!({"v":2,"id":"2","op":op})).is_err());
    }
    for k in [
        "root", "url", "rel", "source", "token", "scope", "job", "binding", "ticket", "file",
    ] {
        let mut bad = v.clone();
        bad[k] = json!("x");
        assert!(w.request(root, bad).is_err());
    }
    v["digest"] = json!({"alg":"sha256","hex":v["head"],"whole":true});
    assert!(w.request(root, v).is_err());
    let mut m = json!({"meter":{"requests":0,"bytes":0},"windows":[{"origin_ms":-100,"track":"video","valid":[100,1100],"bytes":1,"time_base":[1,1000]}]});
    windows(&m).unwrap();
    m["meter"]["bytes"] = json!(1);
    assert!(windows(&m).is_err());
    m["meter"] = json!({"requests":0,"bytes":0});
    m["windows"][0]["track"] = json!("audio");
    assert!(windows(&m).is_err());
    assert_ne!(w.alias("n"), Web::new().alias("n"));
    m["meter"] = json!({"requests":97,"bytes":1});
    assert!(windows(&m).is_err());
}

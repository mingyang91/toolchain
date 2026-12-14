use super::*;
use base64::Engine as _;
use std::{
    io::{self, BufRead, BufReader, Cursor},
    os::unix::{
        fs::PermissionsExt,
        io::AsRawFd,
        net::{UnixListener, UnixStream},
    },
    process::{Command, Stdio},
    thread,
};
use store::Engine;
const MAX: usize = 524284;
const HOST: &str = "org.local.mfp";
struct Job {
    spec: V,
    windows: Vec<Vec<u8>>,
    seq: Vec<u64>,
}
impl Job {
    fn new(v: &V) -> Result<Self> {
        if v.get("range_size").is_some() {
            let size = num(v, "range_size")?;
            ensure!(size > 0 && v.get("windows").is_none(), "range");
            num(&v["meter"], "requests")?;
            num(&v["meter"], "bytes")?;
            ensure!(v["meter"].to_string().len() <= 4096, "meter");
            let mut spec = v.clone();
            let len = size.min(262144);
            spec["windows"] = json!([{"bytes":len},{"bytes":len}]);
            return Ok(Self {
                spec,
                windows: vec![vec![]; 2],
                seq: vec![0; 2],
            });
        }
        let windows = v["windows"].as_array().context("windows")?;
        let n = windows.len();
        ensure!((1..=8).contains(&n), "windows");
        let mut sum = 0;
        let mut video = Vec::new();
        let mut audio = Vec::new();
        for w in windows {
            let track = field(w, "track")?;
            ensure!(
                matches!(track, "audio" | "video" | "av" | "image")
                    && w["time_base"] == json!([1, 1000]),
                "track"
            );
            let origin = w["origin_ms"].as_i64().context("range")?;
            let a = w["valid"][0].as_i64().context("range")?;
            let b = w["valid"][1].as_i64().context("range")?;
            ensure!(
                a >= 0
                    && origin.checked_add(a).is_some_and(|x| x >= 0)
                    && origin.checked_add(b).is_some_and(|x| x <= 86400000)
                    && w["valid"].as_array().context("valid")?.len() == 2
                    && if track == "image" {
                        origin == 0 && a == 0 && b == 0 && n == 1
                    } else {
                        a < b && b <= 120000
                    },
                "range"
            );
            let len = num(w, "bytes")?;
            ensure!(len > 0 && len <= 134217728, "bytes");
            sum += len;
            for (on, spans) in [
                (track != "audio", &mut video),
                (matches!(track, "av" | "audio"), &mut audio),
            ] {
                if on {
                    ensure!(
                        spans.len() < 4
                            && spans
                                .iter()
                                .all(|&(l, r)| origin + b <= l || origin + a >= r),
                        "overlap"
                    );
                    spans.push((origin + a, origin + b))
                }
            }
        }
        ensure!(sum <= 134217728, "limit");
        num(&v["meter"], "requests")?;
        num(&v["meter"], "bytes")?;
        ensure!(v["meter"].to_string().len() <= 4096, "meter");
        Ok(Self {
            spec: v.clone(),
            windows: vec![vec![]; n],
            seq: vec![0; n],
        })
    }
    fn chunk(&mut self, v: &V) -> Result<V> {
        let i = num(v, "window")? as usize;
        let buf = self.windows.get_mut(i).context("window")?;
        ensure!(num(v, "seq")? == self.seq[i], "sequence");
        let data = B64
            .decode(v["data"].as_str().context("data")?)
            .context("base64")?;
        ensure!(
            !data.is_empty()
                && data.len() <= 360 * 1024
                && buf.len() + data.len() <= num(&self.spec["windows"][i], "bytes")? as usize,
            "bytes"
        );
        buf.extend(data);
        self.seq[i] += 1;
        Ok(json!({"job":v["job"]}))
    }
    fn finish(self, e: &Engine, g: &Guard, owner: &str) -> Result<V> {
        if let Some(size) = self.spec["range_size"].as_u64() {
            let a = &self.windows[0];
            let b = &self.windows[1];
            ensure!(
                a.len() == size.min(262144) as usize && b.len() == a.len(),
                "missing_chunk"
            );
            let received = a.len() + b.len();
            let mut v = json!({"size":size,"head":sha(a),"tail":sha(b)});
            if size <= received as u64 {
                let overlap = received - size as usize;
                ensure!(a[a.len() - overlap..] == b[..overlap], "overlap");
                let mut hash = Sha256::new();
                hash.update(a);
                hash.update(&b[overlap..]);
                v["digest"] =
                    json!({"alg":"sha256","whole":true,"hex":format!("{:x}",hash.finalize())});
            }
            let c = e.catalog()?;
            let mut result = files::lookup(&v, &c.files, &c.contents)?;
            result["received"] = json!(received);
            result["meter"] = self.spec["meter"].clone();
            return Ok(result);
        }
        let mut q = extract::Features::default();
        let mut meta = V::Null;
        let mut received = 0;
        let mut unavailable = Vec::new();
        let mut audio_missing = Vec::new();
        let mut visual_windows = Vec::new();
        for (i, b) in self.windows.into_iter().enumerate() {
            let w = &self.spec["windows"][i];
            ensure!(num(w, "bytes")? as usize == b.len(), "missing_chunk");
            received += b.len();
            let track = field(w, "track")?;
            if track == "audio" && self.spec["audio"] == false {
                continue;
            }
            let mut opt = store::opts(&self.spec, &e.infer.cfg);
            opt.audio &= matches!(track, "audio" | "av");
            opt.video &= track != "audio";
            let range: [i64; 2] = serde_json::from_value(w["valid"].clone())?;
            opt.range = Some(range);
            let key = format!(
                "{}-{track}-{:?}-{}-{}",
                sha(&b),
                range,
                opt.video,
                opt.audio
            );
            let (mut part, mut m) = if let Some((p, mut m)) = e.cached(&key) {
                m["cached"] = json!(true);
                (p, m)
            } else {
                let (p, m) = match e
                    .infer
                    .run(&mut Cursor::new(b), opt, g, Vec::new(), |_| Ok(()))
                {
                    Ok(row) => row,
                    Err(err) if track == "audio" && code(&err) == "decode" => {
                        unavailable.push(i);
                        audio_missing.push(i);
                        continue;
                    }
                    Err(err) => return Err(err),
                };
                e.cache(key, &p, &m);
                (p, m)
            };
            if m["cached"].is_null() {
                m["cached"] = json!(false)
            }
            ensure!(part.image == (track == "image"), "track");
            if opt.audio && m["audio_samples"] == 0 {
                audio_missing.push(i);
            }
            let origin = w["origin_ms"].as_i64().context("range")?;
            part.shift(origin);
            if track != "audio" {
                let mut coverage: Vec<[i64; 2]> = Vec::new();
                let mut usable = 0usize;
                for f in part.frames.iter().filter(|f| f.quality >= 0.12) {
                    usable += 1;
                    if let Some(prev) = coverage.last_mut()
                        && f.t <= prev[1]
                    {
                        prev[1] = prev[1].max(f.end)
                    } else {
                        coverage.push([f.t, f.end])
                    }
                }
                let status = if part.frames.is_empty() {
                    unavailable.push(i);
                    "unavailable"
                } else if usable == 0 {
                    "low_texture"
                } else {
                    "comparable"
                };
                visual_windows.push(json!({"window":i,"track":track,"range":[origin+range[0],origin+range[1]],
                    "status":status,"samples":part.frames.len(),"usable":usable,"coverage":coverage}));
            }
            if !part.frames.is_empty() || meta.is_null() {
                meta = m;
                meta["duration_ms"] = V::Null;
            }
            q.merge(part);
        }
        ensure!(!meta.is_null(), "decode");
        let mut v = e.search(&q, meta, None, Some(owner), g)?;
        v["meter"] = self.spec["meter"].clone();
        v["received"] = json!(received);
        v["unavailable_windows"] = json!(unavailable);
        v["visual_windows"] = json!(visual_windows);
        v["audio_unavailable_windows"] = json!(audio_missing);
        Ok(v)
    }
}
fn frame(input: &mut impl Read) -> Result<Vec<u8>> {
    let mut b = [0; 4];
    input.read_exact(&mut b)?;
    let n = u32::from_le_bytes(b) as usize;
    ensure!((1..=MAX).contains(&n), "limit");
    let mut line = vec![0; n];
    input.read_exact(&mut line)?;
    Ok(line)
}
fn send(out: &mut impl Write, b: &[u8]) -> Result<()> {
    ensure!(b.len() <= MAX, "limit");
    out.write_all(&(b.len() as u32).to_le_bytes())?;
    out.write_all(b)?;
    out.flush()?;
    Ok(())
}
fn reply(out: &Mutex<UnixStream>, v: &V, r: Result<V>) -> Result<()> {
    let error = |code: &str| json!({"v":2,"id":v["id"],"ok":false,"error":code,"clear":true});
    let obj = match r {
        Ok(result) => json!({"v":2,"id":v["id"],"ok":true,"result":result}),
        Err(e) => {
            let msg = e.to_string();
            error(
                if msg.len() <= 40 && msg.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') {
                    &msg
                } else {
                    "decode"
                },
            )
        }
    };
    let mut line = serde_json::to_vec(&obj)?;
    if line.len() > MAX {
        line = serde_json::to_vec(&error("limit"))?
    }
    send(&mut *out.lock().unwrap(), &line)
}
struct Session {
    native: bool,
    ready: bool,
    revoked: bool,
    owner: String,
    seen: BTreeSet<String>,
    jobs: BTreeMap<String, Job>,
    running: Arc<Mutex<BTreeMap<String, Arc<AtomicBool>>>>,
}
impl Session {
    fn clear(&mut self, e: &Engine) {
        self.seen.clear();
        self.jobs.clear();
        for f in self.running.lock().unwrap().values() {
            f.store(true, Ordering::Relaxed)
        }
        if self.native {
            e.revoke(&self.owner)
        }
    }
    fn op(
        &mut self,
        v: &V,
        e: &Arc<Engine>,
        g: &Guard,
        out: &Arc<Mutex<UnixStream>>,
    ) -> Result<Option<V>> {
        ensure!(v["v"] == 2 && !self.revoked, "protocol");
        let op = field(v, "op")?;
        ensure!(v.get("url").is_none() && v.get("path").is_none(), "denied");
        ensure!(field(v, "id")?.len() <= 128, "id");
        if self.native {
            ensure!(self.ready || op == "hello", "hello");
            // Validate the review-only surface here, before accessing any
            // catalog, upload state or file. The local CLI is independent.
            let allowed: &[&str] = match op {
                "hello" | "revoke" | "offers" => &[],
                "preflight" => &["ref", "revision"],
                "groups" | "members" => &["after", "revision"],
                "check" => &["binding", "ticket", "revision"],
                "preview" => &["ticket", "side", "frame", "revision"],
                _ => bail!("denied"),
            };
            for (name, value) in v.as_object().context("protocol")? {
                let k = name.as_str();
                ensure!(
                    matches!(k, "v" | "op" | "id" | "timeout_ms") || allowed.contains(&k),
                    "denied"
                );
                if k == "binding" {
                    ensure!(
                        value
                            .as_object()
                            .is_some_and(|m| m.iter().all(|(key, val)| {
                                matches!(
                                    key.as_str(),
                                    "library" | "a" | "b" | "ta" | "tb" | "relation" | "proof"
                                ) && val.is_string()
                            })),
                        "denied"
                    )
                } else {
                    ensure!(!value.is_object() && !value.is_array(), "denied")
                }
            }
        }
        let result = match op {
            "hello" => {
                self.ready = true;
                json!({"ready":true,"max_frame":524288,"protocol":2})
            }
            "status" => e.status()?,
            "inspect" => {
                let c = e.catalog()?;
                let r = c.files.get(field(v, "file")?).context("missing")?;
                let current = if r["materialized"] == true {
                    files::recheck(&e.infer.cfg, r, g).is_ok()
                } else {
                    false
                };
                json!({"library":c.library,"revision":c.revision(),"record":r,"current":current,"facts":r["content"].as_str().and_then(|k|c.contents.get(k))})
            }
            "put" | "withdraw" => e.put(v, op == "withdraw", g)?,
            "batch" => {
                let mut rows = Vec::new();
                let items = v["items"].as_array().context("items")?;
                ensure!(items.len() <= 512, "limit");
                for item in items {
                    if g.check().is_err() {
                        rows.push(
                            json!({"file":item["file"],"tx":item["tx"],"state":"unattempted"}),
                        );
                        continue;
                    }
                    let res = e.put(item, item["op"] == "withdraw", g);
                    let mut row = match res {
                        Ok(mut x) => {
                            x["ok"] = json!(true);
                            x
                        }
                        Err(err) => {
                            json!({"file":item["file"],"state":"failed","error":code(&err),"ok":false})
                        }
                    };
                    row["tx"] = item["tx"].clone();
                    rows.push(row)
                }
                json!({"items":rows})
            }
            "events" => e.events(v)?,
            "resume" => e.resume(g)?,
            "lookup" => {
                let c = e.catalog()?;
                files::lookup(v, &c.files, &c.contents)?
            }
            "query" => e.query(v, g, &self.owner)?,
            "offer" => e.offer(v, g)?,
            "offers" if self.native => e.list_offers(&mut self.seen, g)?,
            "groups" | "members" => e.groups(v, &self.owner, g)?,
            "preview" | "check" => e.review(v, self.native, &self.owner, g)?,
            "begin" => {
                let job = field(v, "job")?;
                ensure!(
                    self.jobs.is_empty() && self.running.lock().unwrap().is_empty(),
                    "busy"
                );
                self.jobs.insert(job.into(), Job::new(v)?);
                json!({"job":job})
            }
            "chunk" => {
                let job = field(v, "job")?;
                let res = self.jobs.get_mut(job).context("job")?.chunk(v);
                if res.is_err() {
                    self.jobs.remove(job);
                }
                res?
            }
            "finish" | "preflight" => {
                // Only the local transport can stream chunks. A browser can
                // claim only a reference listed on its own connection.
                ensure!(self.running.lock().unwrap().is_empty(), "busy");
                let (id, job) = if op == "preflight" {
                    ensure!(self.native, "denied");
                    let id = field(v, "ref")?;
                    ensure!(self.seen.remove(id), "expired");
                    (id.to_owned(), None)
                } else {
                    let id = field(v, "job")?;
                    (id.to_owned(), Some(self.jobs.remove(id).context("job")?))
                };
                let (e, g, out, owner, run, v) = (
                    e.clone(),
                    Guard {
                        cancel: g.cancel.clone(),
                        end: g.end,
                    },
                    out.clone(),
                    self.owner.clone(),
                    self.running.clone(),
                    v.clone(),
                );
                run.lock().unwrap().insert(id.clone(), g.cancel.clone());
                thread::spawn(move || {
                    let r = match job {
                        Some(j) => j.finish(&e, &g, &owner),
                        None => e.preflight(&v, &g),
                    };
                    let mut map = run.lock().unwrap();
                    map.remove(&id);
                    let _ = reply(&out, &v, g.check().and(r));
                });
                return Ok(None);
            }
            "cancel" => {
                let id = field(v, "job")?;
                self.jobs.remove(id);
                if let Some(f) = self.running.lock().unwrap().get(id) {
                    f.store(true, Ordering::Relaxed)
                }
                json!({"job":id,"cancelled":true,"clear":true})
            }
            "revoke" => {
                self.clear(e);
                self.revoked = true;
                json!({"clear":true})
            }
            _ => bail!("operation"),
        };
        Ok(Some(result))
    }
}
fn connection(mut s: UnixStream, e: Arc<Engine>) -> Result<()> {
    s.set_nonblocking(false)?;
    let (mut uid, mut gid) = (0, 0);
    ensure!(
        unsafe {
            libc::getpeereid(s.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == libc::getuid()
        },
        "user"
    );
    s.set_read_timeout(Some(Duration::from_secs(300)))?;
    s.set_write_timeout(Some(Duration::from_secs(30)))?;
    let mut b = [0];
    s.read_exact(&mut b)?;
    ensure!(b[0] <= 1, "client");
    let native = b[0] == 1;
    if native {
        s.set_read_timeout(Some(Duration::from_secs(930)))?;
    }
    let out = Arc::new(Mutex::new(s.try_clone()?));
    let mut session = Session {
        native,
        ready: false,
        revoked: false,
        owner: if native { key() } else { "local".into() },
        jobs: BTreeMap::new(),
        seen: BTreeSet::new(),
        running: Default::default(),
    };
    while let Ok(bytes) = frame(&mut s) {
        let v = serde_json::from_slice::<V>(&bytes).unwrap_or(V::Null);
        let timeout = v["timeout_ms"].as_u64().unwrap_or(120000).min(3600000);
        let g = Guard {
            end: Instant::now() + Duration::from_millis(timeout),
            cancel: Default::default(),
        };
        let r = g.check().and_then(|_| session.op(&v, &e, &g, &out));
        if let Some(r) = r.transpose()
            && reply(&out, &v, r).is_err()
        {
            break;
        }
    }
    session.clear(&e);
    Ok(())
}
fn serve(state: &Path, cfg: V, background: bool) -> Result<()> {
    ffmpeg_next::init()?;
    ffmpeg_next::log::set_level(ffmpeg_next::log::Level::Quiet);
    let e = Arc::new(Engine::new(state, cfg)?);
    let sock = state.join("socket");
    if sock.exists() {
        fs::remove_file(&sock)?
    }
    let listener = UnixListener::bind(&sock)?;
    fs::set_permissions(&sock, fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    println!("{{\"ready\":true}}");
    let mut idle = Instant::now();
    loop {
        match listener.accept() {
            Ok((s, _)) => {
                if Arc::strong_count(&e) < 32 {
                    let engine = e.clone();
                    thread::spawn(move || {
                        let _ = connection(s, engine);
                    });
                }
            }
            Err(ref err) if err.kind() == io::ErrorKind::WouldBlock => {
                if let Ok(mut cache) = e.recent.try_lock() {
                    cache.retain(|_, (t, _, _)| t.elapsed().as_secs() < 30)
                }
                if let Ok(mut cache) = e.blocks.try_lock() {
                    cache.retain(|_, (t, _, _)| t.elapsed().as_secs() < 30)
                }
                if let Ok(mut m) = e.infer.model.try_lock()
                    && m.as_ref().is_some_and(|m| m.last.elapsed().as_secs() >= 30)
                {
                    *m = None
                }
                let pending = if let Ok(mut offers) = e.offers.try_lock() {
                    offers.retain(|_, o| o.live());
                    !offers.is_empty()
                } else {
                    true
                };
                if pending || Arc::strong_count(&e) > 1 {
                    idle = Instant::now()
                }
                if background && idle.elapsed().as_secs() > 90 {
                    break;
                }
                thread::sleep(Duration::from_millis(5))
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}
fn connect(state: &Path, native: bool) -> Result<UnixStream> {
    let sock = state.join("socket");
    let mut stream = if let Ok(s) = UnixStream::connect(&sock) {
        s
    } else {
        Command::new(env::current_exe()?)
            .arg("background")
            .arg(state)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let start = Instant::now();
        loop {
            if let Ok(s) = UnixStream::connect(&sock) {
                break s;
            }
            ensure!(start.elapsed().as_secs() < 5, "unavailable");
            thread::sleep(Duration::from_millis(20))
        }
    };
    stream.write_all(&[native as u8])?;
    Ok(stream)
}
fn call(mut s: UnixStream, native: bool) -> Result<()> {
    if native {
        let mut rx = s.try_clone()?;
        thread::spawn(move || {
            let mut input = io::stdin().lock();
            while let Ok(b) = frame(&mut input) {
                if send(&mut s, &b).is_err() {
                    break;
                }
            }
            let _ = s.shutdown(std::net::Shutdown::Write);
        });
        let mut out = io::stdout().lock();
        while let Ok(b) = frame(&mut rx) {
            send(&mut out, &b)?
        }
    } else {
        let mut input = BufReader::new(io::stdin().lock());
        let mut out = io::stdout().lock();
        loop {
            let mut line = Vec::new();
            if input
                .by_ref()
                .take((MAX + 2) as u64)
                .read_until(b'\n', &mut line)?
                == 0
            {
                break;
            }
            if line.last() == Some(&b'\n') {
                line.pop();
            }
            send(&mut s, &line)?;
            out.write_all(&frame(&mut s)?)?;
            out.write_all(b"\n")?;
            out.flush()?
        }
    }
    Ok(())
}
fn write_new(p: &Path, b: &[u8]) -> Result<()> {
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(p)?;
    f.write_all(b)?;
    f.sync_all()?;
    Ok(())
}
fn arg(args: &[String], i: usize) -> Result<&str> {
    args.get(i).map(String::as_str).context("argument")
}
pub fn run() -> Result<()> {
    unsafe {
        libc::umask(0o077);
    }
    let args = env::args().collect::<Vec<_>>();
    let op = arg(&args, 1)?;
    let exe = env::current_exe()?;
    let native = op.starts_with("chrome-extension://");
    let state = if native {
        exe.parent().context("state")?.to_owned()
    } else {
        PathBuf::from(arg(&args, 2)?)
    };
    files::verify_dir(&state)?;
    let state = state.canonicalize()?;
    let config = state.join("config.json");
    if op == "init" {
        let roots = arg(&args, 3)?;
        let mut map = if roots.starts_with('{') {
            serde_json::from_str::<V>(roots)?
        } else {
            json!({"default":roots})
        };
        let entries = map.as_object_mut().context("roots")?;
        ensure!(!entries.is_empty(), "roots");
        for v in entries.values_mut() {
            let dir = Path::new(v.as_str().or_else(|| v["dir"].as_str()).context("dir")?);
            ensure!(dir.is_absolute() && dir.is_dir(), "root");
            let root = dir.canonicalize()?;
            ensure!(
                !state.starts_with(&root) && !root.starts_with(&state),
                "root"
            );
            let read_only = v["query_only"] == true;
            let identity = if read_only {
                files::directory_id(&root)?
            } else {
                V::Null
            };
            *v = json!({"dir":root,"query_only":read_only,"identity":identity})
        }
        let ext = arg(&args, 5)?;
        let backend = arg(&args, 6)?;
        ensure!(
            ext.len() == 32
                && ext.bytes().all(|x| (b'a'..=b'p').contains(&x))
                && matches!(backend, "cpu" | "metal"),
            "configuration"
        );
        let model = Path::new(arg(&args, 4)?).canonicalize()?;
        ensure!(sha(&fs::read(&model)?) == extract::MODEL, "weights");
        let cfg = json!({"roots":map,"model":model,"backend":backend,"origin":format!("chrome-extension://{ext}/"),"library":key()});
        write_new(&config, &serde_json::to_vec(&cfg)?)?;
        println!(
            "{}",
            json!({"initialized":true,"library":cfg["library"],"device":extract::device_status(&cfg)})
        );
        return Ok(());
    }
    let cfg: V = serde_json::from_slice(&fs::read(config)?)?;
    if native {
        ensure!(cfg["origin"] == op, "origin");
        return call(connect(&state, true)?, true);
    }
    match op {
        "diagnose" => {
            println!("{}", extract::device_status(&cfg));
            Ok(())
        }
        "call" => call(connect(&state, false)?, false),
        "serve" | "background" => serve(&state, cfg, op == "background"),
        "register" => {
            let dest = Path::new(arg(&args, 3)?);
            ensure!(dest.is_absolute() && dest.is_dir(), "dir");
            let host = state.join("mfp");
            write_new(&host, &fs::read(exe)?)?;
            fs::set_permissions(&host, fs::Permissions::from_mode(0o700))?;
            let manifest = json!({"name":HOST,"description":"Local media review","path":host,"type":"stdio","allowed_origins":[cfg["origin"]]});
            write_new(
                &dest.join(format!("{HOST}.json")),
                &serde_json::to_vec(&manifest)?,
            )?;
            println!("{}", json!({"registered":true}));
            Ok(())
        }
        _ => bail!("command"),
    }
}

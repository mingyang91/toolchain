use super::*;
use base64::Engine as _;
use std::{
    io::Cursor,
    os::unix::{fs::MetadataExt, net::UnixStream},
    thread,
};
use store::Engine;
const MAX: usize = 524284;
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
pub(crate) fn frame(input: &mut impl Read) -> Result<Vec<u8>> {
    let mut b = [0; 4];
    input.read_exact(&mut b)?;
    let n = u32::from_le_bytes(b) as usize;
    ensure!((1..=MAX).contains(&n), "limit");
    let mut line = vec![0; n];
    input.read_exact(&mut line)?;
    Ok(line)
}
pub(crate) fn send(out: &mut impl Write, b: &[u8]) -> Result<()> {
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
    ready: bool,
    revoked: bool,
    owner: String,
    jobs: BTreeMap<String, Job>,
    running: Arc<Mutex<BTreeMap<String, Arc<AtomicBool>>>>,
}
impl Session {
    fn clear(&mut self, e: &Engine) {
        self.jobs.clear();
        for f in self.running.lock().unwrap().values() {
            f.store(true, Ordering::Relaxed)
        }
        e.revoke(&self.owner)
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
        ensure!(self.ready || op == "hello", "hello");
        let result = match op {
            "hello" => {
                self.ready = true;
                json!({"ready":true,"max_frame":524288,"protocol":2})
            }
            "lookup" => {
                let c = e.catalog()?;
                files::lookup(v, &c.files, &c.contents)?
            }
            "preview" | "check" => e.review(v, &self.owner, g)?,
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
            "finish" => {
                ensure!(self.running.lock().unwrap().is_empty(), "busy");
                let id = field(v, "job")?.to_owned();
                let job = self.jobs.remove(&id).context("job")?;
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
                    let r = job.finish(&e, &g, &owner);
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
    // Only one in-process socket pair. No listener and no daemon fallback.
    s.set_read_timeout(Some(Duration::from_secs(300)))?;
    s.set_write_timeout(Some(Duration::from_secs(30)))?;
    let out = Arc::new(Mutex::new(s.try_clone()?));
    let mut session = Session {
        ready: false,
        revoked: false,
        owner: key(),
        jobs: BTreeMap::new(),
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
pub(crate) fn companion(engine: Arc<Engine>) -> Result<UnixStream> {
    let (a, b) = UnixStream::pair()?;
    thread::spawn(move || {
        let _ = connection(b, engine);
    });
    Ok(a)
}

fn private_readonly(path: &Path) -> Result<()> {
    let m = fs::symlink_metadata(path)?;
    ensure!(
        m.is_file()
            && m.mode() & 0o777 == 0o400
            && m.nlink() == 1
            && m.uid() == unsafe { libc::getuid() },
        "private"
    );
    Ok(())
}

pub fn run() -> Result<()> {
    unsafe {
        libc::umask(0o077);
    }
    let exe = env::current_exe()?;
    let state = exe.parent().context("state")?;
    files::verify_dir(state)?;
    let config = state.join("config.json");
    private_readonly(&config)?;
    let cfg: V = serde_json::from_slice(&fs::read(&config)?)?;
    let arg = env::args().nth(1).context("origin")?;
    let origin = field(&cfg, "origin")?;
    let id = origin
        .strip_prefix("chrome-extension://")
        .and_then(|s| s.strip_suffix('/'))
        .context("origin")?;
    ensure!(
        id.len() == 32 && id.bytes().all(|x| (b'a'..=b'p').contains(&x)),
        "origin"
    );
    ensure!(arg == "--check" || arg == origin, "origin");
    let file = state.join("index.redb");
    private_readonly(&file)?;
    let stamp = files::stamp(&fs::symlink_metadata(&file)?)?;
    ensure!(cfg["index"] == stamp, "snapshot");
    ffmpeg_next::init()?;
    ffmpeg_next::log::set_level(ffmpeg_next::log::Level::Quiet);
    let engine = Arc::new(Engine::new(state, cfg)?);
    ensure!(
        stamp == files::stamp(&fs::symlink_metadata(&file)?)?,
        "snapshot"
    );
    if arg == "--check" {
        let r = engine.status()?;
        ensure!(
            r["complete"] == true && r["device"]["available"] == true && r["pending"] == 0,
            "device"
        );
        ensure!(
            sha(&fs::read(field(&engine.infer.cfg, "model")?)?) == extract::MODEL,
            "weights"
        );
        println!(
            "{}",
            json!({"readonly":true,"complete":true,"cursor":r["cursor"],"files":r["files"],
            "pending":r["pending"],"backend":r["backend"],"eligible":0})
        );
        return Ok(());
    }
    web::native(state, engine)
}

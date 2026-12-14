use super::*;
use extract::{Features, Frame, Inference, SCHEMA};
use redb::{Database, MultimapTableDefinition, ReadableDatabase, ReadableTable, TableDefinition};
const DATA: TableDefinition<&str, &[u8]> = TableDefinition::new("data");
const AUDIO: MultimapTableDefinition<u32, u64> = MultimapTableDefinition::new("audio");
const ROWS: TableDefinition<&str, &[u8]> = TableDefinition::new("rows");
// Covers accidental corruption and mismatched keys. This is not authentication.
// Keep the tag at the end so serialization needs no extra copy of a large block.
fn digest(k: &str, data: &[u8]) -> [u8; 32] {
    Sha256::new()
        .chain_update(k.as_bytes())
        .chain_update([0])
        .chain_update(data)
        .finalize()
        .into()
}
fn seal(k: &str, mut data: Vec<u8>) -> Vec<u8> {
    data.extend_from_slice(&digest(k, &data));
    data
}
fn verified<'a>(k: &str, data: &'a [u8]) -> Result<&'a [u8]> {
    let (bytes, check) = data
        .split_at_checked(data.len().checked_sub(32).context("integrity")?)
        .context("integrity")?;
    ensure!(digest(k, bytes) == check, "integrity");
    Ok(bytes)
}
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Catalog {
    pub library: String,
    pub cursor: u64,
    counts: [u64; 3],
    #[serde(skip)]
    pub files: BTreeMap<String, V>,
    #[serde(skip)]
    pub contents: BTreeMap<String, V>,
    #[serde(skip)]
    pub edges: BTreeMap<String, V>,
    pub pending: BTreeSet<String>,
    pub progress: BTreeMap<String, String>,
    pub schema: String,
}
impl Catalog {
    // During a write only the small header and modified rows are staged.
    // Readers keep an immutable view of the last committed generation.
    fn changes(&self) -> Self {
        Self {
            schema: self.schema.clone(),
            library: self.library.clone(),
            cursor: self.cursor,
            counts: self.counts,
            pending: self.pending.clone(),
            progress: self.progress.clone(),
            ..Self::default()
        }
    }
    fn publish(&mut self, delta: Self) {
        self.cursor = delta.cursor;
        self.counts = delta.counts;
        self.pending = delta.pending;
        self.progress = delta.progress;
        self.files.extend(delta.files);
        self.contents.extend(delta.contents);
        self.edges.extend(delta.edges);
    }

    pub fn active(&self) -> BTreeSet<String> {
        self.files
            .values()
            .filter_map(|v| v["content"].as_str().map(str::to_owned))
            .collect()
    }
    pub fn revision(&self) -> String {
        format!("{}-{}", self.library, self.cursor)
    }
    fn event(&mut self, file: &str, phase: &str) -> V {
        self.cursor += 1;
        let r = &self.files[file];
        json!({"library":self.library,"cursor":self.cursor,"utc_ms":now(),"file":file,"tx":r["tx"],"token":r["token"],"state":r["state"],"phase":phase})
    }
}
pub struct Engine {
    pub db: Database,
    snapshot: Mutex<Arc<Catalog>>,
    pub infer: Inference,
    pub writer: Mutex<()>,
    pub offers: Mutex<BTreeMap<String, review::Offer>>,
    pub tickets: Mutex<BTreeMap<String, V>>,
    pub recent: Mutex<BTreeMap<String, (Instant, Features, V)>>,
    pub blocks: Mutex<BTreeMap<String, (Instant, usize, Arc<Features>)>>,
}
pub fn opts(v: &V, cfg: &V) -> input::Options {
    input::Options {
        video: v["video"] != false,
        audio: v["audio"] != false,
        preview: None,
        range: None,
        vt: cfg["backend"] == "metal",
        refine: !v.is_null(),
    }
}
fn postings(f: &Features) -> impl Iterator<Item = u32> + '_ {
    f.sounds
        .iter()
        .flat_map(|s| {
            s.wang
                .iter()
                .map(|h| h.0)
                .chain(s.panako.iter().map(|h| h.0 ^ 0x80000000))
        })
        .filter(|h| h.wrapping_mul(2654435761) >> 27 == 0)
}
fn id(key: &str) -> u64 {
    u64::from_str_radix(&key[..16], 16).unwrap()
}
impl Engine {
    pub fn new(state: &Path, cfg: V) -> Result<Self> {
        let db = Database::create(state.join("index.redb"))?;
        let tx = db.begin_write()?;
        {
            let mut t = tx.open_table(DATA)?;
            let exists = t.get("catalog")?.is_some();
            if !exists {
                ensure!(
                    t.iter()?.next().is_none() && tx.open_table(ROWS)?.iter()?.next().is_none(),
                    "catalog"
                );
                let c = Catalog {
                    library: cfg["library"].as_str().unwrap().into(),
                    schema: SCHEMA.into(),
                    ..Default::default()
                };
                t.insert("catalog", serde_json::to_vec(&c)?.as_slice())?;
            }
            tx.open_multimap_table(AUDIO)?;
            tx.open_table(ROWS)?;
        }
        tx.commit()?;
        let catalog = {
            let r = db.begin_read()?;
            let meta = r.open_table(DATA)?;
            let raw = meta.get("catalog")?.context("catalog")?;
            let mut c: Catalog = serde_json::from_slice(raw.value())?;
            ensure!(c.schema == SCHEMA && c.library == cfg["library"], "rebuild");
            for pair in r.open_table(ROWS)?.iter()? {
                let (k, row) = pair?;
                let (kind, key) = k.value().split_at_checked(1).context("row")?;
                let map = match kind {
                    "f" => &mut c.files,
                    "c" => &mut c.contents,
                    "e" => &mut c.edges,
                    _ => bail!("row"),
                };
                map.insert(
                    key.to_owned(),
                    serde_json::from_slice(verified(k.value(), row.value())?)?,
                );
            }
            ensure!(
                c.counts
                    == [
                        c.files.len() as u64,
                        c.contents.len() as u64,
                        c.edges.len() as u64
                    ],
                "catalog"
            );
            for (k, facts) in &c.contents {
                ensure!(
                    facts["sha256"] == *k && meta.get(k.as_str())?.is_some(),
                    "features"
                );
                if facts["image"] == true {
                    ensure!(meta.get(format!("orb:{k}").as_str())?.is_some(), "orb");
                }
            }
            for (id, f) in &c.files {
                ensure!(f["file"] == *id, "catalog");
                if let Some(k) = f["content"].as_str() {
                    ensure!(
                        c.contents.contains_key(k)
                            && (f["state"] != "pending" || c.pending.contains(k)),
                        "catalog"
                    );
                }
            }
            ensure!(
                c.progress.len() <= 1
                    && c.progress.keys().all(|k| c.pending.contains(k))
                    && c.pending.is_subset(&c.active()),
                "progress"
            );
            for pair in c.edges.keys() {
                let (x, y) = pair.split_once(':').context("edge")?;
                ensure!(
                    x <= y && c.contents.contains_key(x) && c.contents.contains_key(y),
                    "edge"
                );
            }
            c
        };
        let e = Self {
            db,
            snapshot: Mutex::new(Arc::new(catalog)),
            infer: Inference {
                cfg,
                model: Mutex::new(None),
            },
            writer: Mutex::new(()),
            tickets: Mutex::new(BTreeMap::new()),
            offers: Default::default(),
            recent: Default::default(),
            blocks: Default::default(),
        };
        Ok(e)
    }
    fn read(&self, k: &str) -> Result<Option<Vec<u8>>> {
        let t = self.db.begin_read()?.open_table(DATA)?;
        Ok(t.get(k)?.map(|v| v.value().to_vec()))
    }
    pub fn catalog(&self) -> Result<Arc<Catalog>> {
        Ok(self
            .snapshot
            .lock()
            .map_err(|_| anyhow::anyhow!("catalog"))?
            .clone())
    }
    // Keep the descriptor block separate. Only possible still-image
    // neighbours need local keypoints. Videos and screenshots never do.
    pub fn detailed(&self, k: &str, brief: Arc<Features>) -> Result<Arc<Features>> {
        if !brief.image {
            return Ok(brief);
        }
        let mut full = (*brief).clone();
        let f = full.frames.first_mut().context("frame")?;
        let key = format!("orb:{k}");
        (f.orb, f.mirror) =
            bincode::deserialize(verified(&key, &self.read(&key)?.context("orb")?)?)?;
        Ok(Arc::new(full))
    }
    pub fn features(&self, k: &str) -> Result<Arc<Features>> {
        // A hot reference is shared by readers, never keep a second copy
        // per client. Bound cache by encoded bytes, separately from RSS.
        const LIMIT: usize = 64 * 1024 * 1024;
        if let Some((at, _, f)) = self.blocks.lock().unwrap().get_mut(k) {
            *at = Instant::now();
            return Ok(f.clone());
        }
        let data = self.read(k)?.context("features")?;
        let f = Arc::new(bincode::deserialize::<Features>(verified(k, &data)?)?);
        if data.len() <= LIMIT {
            let mut cache = self.blocks.lock().unwrap();
            let mut bytes = cache.values().map(|v| v.1).sum::<usize>();
            while bytes + data.len() > LIMIT {
                let id = cache.iter().min_by_key(|(_, v)| v.0).unwrap().0.clone();
                bytes -= cache.remove(&id).unwrap().1
            }
            cache.insert(k.to_owned(), (Instant::now(), data.len(), f.clone()));
        }
        Ok(f)
    }
    pub fn ordered(&self, c: &Catalog, q: &Features) -> Result<Vec<String>> {
        let t = self.db.begin_read()?.open_multimap_table(AUDIO)?;
        let mut counts = BTreeMap::new();
        for h in postings(q).take(4096) {
            for row in t.get(h)? {
                *counts.entry(row?.value()).or_insert(0usize) += 1
            }
        }
        let mut rows: Vec<_> = c.active().into_iter().collect();
        rows.sort_by_key(|k| std::cmp::Reverse(counts.get(&id(k)).copied().unwrap_or(0)));
        Ok(rows)
    }
    pub fn cached(&self, key: &str) -> Option<(Features, V)> {
        let mut cache = self.recent.lock().unwrap();
        cache.retain(|_, (t, _, _)| t.elapsed().as_secs() < 30);
        cache.get(key).map(|(_, q, m)| (q.clone(), m.clone()))
    }
    pub fn cache(&self, key: String, q: &Features, m: &V) {
        if q.frames.len() + q.fine.len() > 700 || q.sounds.iter().any(|s| s.end - s.start > 60000) {
            return;
        }
        let mut c = self.recent.lock().unwrap();
        if c.len() >= 8 {
            let first = c.iter().min_by_key(|v| v.1.0).unwrap().0.to_owned();
            c.remove(&first);
        }
        c.insert(key, (Instant::now(), q.clone(), m.clone()));
    }
    pub fn status(&self) -> Result<V> {
        let c = self.catalog()?;
        let device = extract::device_status(&self.infer.cfg);
        let model = match self.infer.model.try_lock() {
            Ok(guard) => Some(guard),
            Err(std::sync::TryLockError::WouldBlock) => None,
            Err(std::sync::TryLockError::Poisoned(_)) => bail!("model_state"),
        };
        Ok(
            json!({"ready":true,"complete":c.pending.is_empty(),"library":c.library,"schema":c.schema,"backend":device["backend"],"device":device,"cursor":c.cursor,
 "files":c.files.values().filter(|v|v["state"]!="withdrawn").count(),"contents":c.active().len(),"pending":c.pending.len(),
 "unmaterialized":c.files.values().filter(|v|v["state"]=="unmaterialized").count(),
 "model_busy":model.is_none(),"model_loaded":model.as_ref().map(|v|v.is_some()),
 "metal_bytes":model.as_ref().map(|v|v.as_ref().map_or(0,|m|m.allocated()))}),
        )
    }
    pub fn events(&self, v: &V) -> Result<V> {
        let c = self.catalog()?;
        ensure!(v["library"].is_null() || v["library"] == c.library, "stale");
        let after = if v.get("after").is_some() {
            num(v, "after")?
        } else {
            0
        };
        ensure!(after <= c.cursor, "cursor");
        let mut events = Vec::new();
        for i in after + 1..=c.cursor.min(after + 200) {
            events.push(serde_json::from_slice::<V>(
                &self.read(&format!("e{i}"))?.context("event")?,
            )?)
        }
        let cursor = after + events.len() as u64;
        Ok(
            json!({"library":c.library,"events":events,"cursor":cursor,"high_water":c.cursor,"has_more":cursor<c.cursor}),
        )
    }
    fn save(
        &self,
        mut c: Catalog,
        events: &[V],
        extra: impl FnOnce(&redb::WriteTransaction) -> Result<()>,
    ) -> Result<()> {
        let w = self.db.begin_write()?;
        {
            let mut t = w.open_table(DATA)?;
            let mut rows = w.open_table(ROWS)?;
            for (count, (tag, map)) in
                c.counts
                    .iter_mut()
                    .zip([("f", &c.files), ("c", &c.contents), ("e", &c.edges)])
            {
                for (k, v) in map {
                    let key = format!("{tag}{k}");
                    if rows
                        .insert(key.as_str(), seal(&key, serde_json::to_vec(v)?).as_slice())?
                        .is_none()
                    {
                        *count += 1;
                    }
                }
            }
            t.insert("catalog", serde_json::to_vec(&c)?.as_slice())?;
            for e in events {
                t.insert(
                    format!("e{}", e["cursor"]).as_str(),
                    serde_json::to_vec(e)?.as_slice(),
                )?;
            }
        }
        extra(&w)?;
        // A failed transaction cannot publish a partial in-memory view.
        // Copy on write only when a reader still holds the old snapshot.
        w.commit()?;
        let mut live = self.snapshot.lock().unwrap();
        Arc::make_mut(&mut *live).publish(c);
        Ok(())
    }
    fn extract(&self, k: &str, f: &mut fs::File, g: &Guard) -> Result<(Features, V)> {
        let mut seed = Vec::new();
        let mut block = 0;
        while let Some(data) = self.read(&format!("stage{k}.{block}"))? {
            seed.extend(bincode::deserialize::<Vec<Frame>>(&data)?);
            block += 1;
        }
        self.infer
            .run(f, opts(&V::Null, &self.infer.cfg), g, seed, |rows| {
                let w = self.db.begin_write()?;
                w.open_table(DATA)?.insert(
                    format!("stage{k}.{block}").as_str(),
                    bincode::serialize(rows)?.as_slice(),
                )?;
                w.commit()?;
                block += 1;
                Ok(())
            })
    }
    pub fn put(&self, v: &V, withdraw: bool, g: &Guard) -> Result<V> {
        let _writer = self.writer.lock().unwrap();
        let file = field(v, "file")?;
        let tx = field(v, "tx")?;
        ensure!(
            [file, tx].iter().all(|x| x.len() <= 128
                && x.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-:".contains(&b))),
            "id"
        );
        let mut req = v.clone();
        for k in ["v", "id", "timeout_ms", "op"] {
            req.as_object_mut().unwrap().remove(k);
        }
        let payload = sha(&serde_json::to_vec(&(withdraw, req))?);
        let op = format!("tx{tx}");
        if let Some(saved) = self.read(&op)? {
            let r: V = serde_json::from_slice(&saved)?;
            ensure!(r["payload"] == payload, "conflict");
            if !r["receipt"].is_null() {
                return Ok(r["receipt"].clone());
            }
        }
        let result = (|| -> Result<V> {
            let base = self.catalog()?;
            let mut c = base.changes();
            ensure!(
                v.get("expect").is_some()
                    && base
                        .files
                        .get(file)
                        .map_or(v["expect"].is_null(), |r| r["token"] == v["expect"]),
                "conflict"
            );
            let token = key();
            let mut row =
                json!({"file":file,"token":token,"tx":tx,"state":"withdrawn","content":null});
            let mut added = None;
            let mut reused = false;
            if !withdraw {
                let sources = files::sources(v)?;
                row = json!({"file":file,"token":token,"tx":tx,"rel":v["rel"],"root":v["root"],"eligible":v["eligible"]==true,"class":v["class"],"sources":sources,
 "materialized":v["materialized"]==true,"state":"unmaterialized","content":null});
                if v["materialized"] == true {
                    let (mut f, stamp) = files::open(&self.infer.cfg, v, true)?;
                    let mut facts = files::hash(&mut f, g)?;
                    let k = field(&facts, "sha256")?.to_owned();
                    ensure!(v["sha256"].is_null() || v["sha256"] == k, "digest");
                    row["content"] = json!(k);
                    row["stamp"] = stamp.clone();
                    row["state"] = json!("pending");
                    reused = base.contents.contains_key(&k);
                    if !reused {
                        let (feat, mut meta) = self.extract(&k, &mut f, g)?;
                        meta["size"] = facts["size"].clone();
                        facts["meta"] = meta;
                        facts["jpeg"] = json!(feat.jpeg);
                        facts["image"] = json!(feat.image);
                        facts["visual"] = json!(feat.visual());
                        facts["bytes"] = json!(feat.frames.len());
                        c.contents.insert(k.clone(), facts);
                        added = Some((k.clone(), feat))
                    }
                    ensure!(files::open(&self.infer.cfg, v, true)?.1 == stamp, "changed");
                    c.pending.insert(k);
                }
            }
            // Only the replaced content can lose its last active owner.
            if let Some(prev) = base.files.get(file).and_then(|r| r["content"].as_str())
                && row["content"] != prev
                && c.pending.contains(prev)
                && !base
                    .files
                    .iter()
                    .any(|(id, r)| id != file && r["content"] == prev)
            {
                c.pending.remove(prev);
                c.progress.remove(prev);
            }
            drop(base);
            c.files.insert(file.into(), row);
            let events = vec![c.event(
                file,
                if withdraw {
                    "withdrawn"
                } else if v["materialized"] == true {
                    "committed"
                } else {
                    "unmaterialized"
                },
            )];
            let receipt = json!({"file":file,"token":token,"content":c.files[file]["content"],"reused":reused,"cursor":c.cursor,"state":c.files[file]["state"],"library":c.library});
            g.check()?;
            let recover = v["defer"] != true && !c.pending.is_empty();
            self.save(c, &events, |w| {
                let mut t = w.open_table(DATA)?;
                t.insert(
                    op.as_str(),
                    serde_json::to_vec(&json!({"receipt":receipt,"payload":payload}))?.as_slice(),
                )?;
                if let Some((k, mut f)) = added {
                    if f.image {
                        let frame = f.frames.first_mut().context("frame")?;
                        let blocks = (
                            std::mem::take(&mut frame.orb),
                            std::mem::take(&mut frame.mirror),
                        );
                        let key = format!("orb:{k}");
                        t.insert(
                            key.as_str(),
                            seal(&key, bincode::serialize(&blocks)?).as_slice(),
                        )?;
                    }
                    t.insert(k.as_str(), seal(&k, bincode::serialize(&f)?).as_slice())?;
                    let mut ix = w.open_multimap_table(AUDIO)?;
                    for h in postings(&f) {
                        ix.insert(h, id(&k))?;
                    }
                    for i in 0.. {
                        if t.remove(format!("stage{k}.{i}").as_str())?.is_none() {
                            break;
                        }
                    }
                }
                Ok(())
            })?;
            if recover {
                self.recover(g)?;
            }
            Ok(receipt)
        })();
        if let Err(err) = &result {
            if let Some(saved) = self.read(&op)? {
                let r: V = serde_json::from_slice(&saved)?;
                if !r["receipt"].is_null() {
                    return Ok(r["receipt"].clone());
                }
            } else {
                let mut c = self.catalog()?.changes();
                c.cursor += 1;
                let e = json!({"library":c.library,"cursor":c.cursor,"utc_ms":now(),"file":file,"tx":tx,"state":"failed","phase":"failed","error":code(err)});
                self.save(c, std::slice::from_ref(&e), |w| {
                    w.open_table(DATA)?.insert(
                        op.as_str(),
                        serde_json::to_vec(&json!({"payload":payload,"failure":e}))?.as_slice(),
                    )?;
                    Ok(())
                })?;
            }
        }
        result
    }
    pub fn resume(&self, g: &Guard) -> Result<V> {
        let _writer = self.writer.lock().unwrap();
        self.recover(g)?;
        self.status()
    }
    fn recover(&self, g: &Guard) -> Result<()> {
        // The writer owns the active file set for this entire pass.
        let active = self.catalog()?.active();
        let mut c = self.catalog()?.changes();
        // Finish the single checkpointed scan first. A later insertion may
        // sort before its cursor. That new scan must still compare against
        // this content after it becomes ready, even across repeated restarts.
        while let Some(k) = c
            .progress
            .keys()
            .next()
            .or_else(|| c.pending.first())
            .cloned()
        {
            ensure!(c.pending.contains(&k) && c.progress.len() <= 1, "progress");
            let base = self.catalog()?;
            let a = self.detailed(&k, self.features(&k)?)?;
            let mut saved = Instant::now();
            for other in &active {
                if c.progress.get(&k).is_some_and(|last| last >= other)
                    || other != &k && c.pending.contains(other)
                {
                    continue;
                }
                if let Err(err) = g.check() {
                    self.save(c, &[], |_| Ok(()))?;
                    return Err(err);
                }
                let (x, y) = if &k <= other {
                    (&k, other)
                } else {
                    (other, &k)
                };
                let pair = format!("{x}:{y}");
                if base.edges.contains_key(&pair) {
                    continue;
                }
                let brief = self.features(other)?;
                let same_jpeg = &a.jpeg == other || brief.jpeg == k;
                let always = &k == other || same_jpeg;
                if always || compare::far_score(&a, &brief).is_none() {
                    let b = if a.image && brief.image && &k != other {
                        self.detailed(other, brief)?
                    } else {
                        brief
                    };
                    let v = if &k <= other {
                        compare::compare(&a, &b, &k == other, same_jpeg, false, g)?
                    } else {
                        compare::compare(&b, &a, false, same_jpeg, false, g)?
                    };
                    if v["accepted"] == true
                        || &k == other
                        || v["routes"]["audio"] == "match"
                        || v["still"].is_object()
                        || v["ambiguous"].as_array().is_some_and(|a| !a.is_empty())
                    {
                        c.edges.insert(pair, v);
                    }
                }
                c.progress.insert(k.clone(), other.clone());
                if saved.elapsed() >= Duration::from_secs(2) {
                    self.save(c, &[], |_| Ok(()))?;
                    c = self.catalog()?.changes();
                    saved = Instant::now()
                }
            }
            c.progress.remove(&k);
            c.pending.remove(&k);
            let files = base
                .files
                .iter()
                .filter(|(_, r)| r["content"] == k && r["state"] == "pending")
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            let mut events = Vec::new();
            for f in files {
                let mut row = base.files[&f].clone();
                row["state"] = json!("ready");
                c.files.insert(f.clone(), row);
                events.push(c.event(&f, "ready"))
            }
            drop(base);
            self.save(c, &events, |_| Ok(()))?;
            c = self.catalog()?.changes();
        }
        Ok(())
    }
}

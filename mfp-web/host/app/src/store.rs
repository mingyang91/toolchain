use super::*;
use extract::{Features, Inference, SCHEMA};
use redb::{
    MultimapTableDefinition, ReadOnlyDatabase, ReadableDatabase, ReadableTable, TableDefinition,
};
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
    pub fn active(&self) -> BTreeSet<String> {
        self.files
            .values()
            .filter_map(|v| v["content"].as_str().map(str::to_owned))
            .collect()
    }
    pub fn revision(&self) -> String {
        format!("{}-{}", self.library, self.cursor)
    }
}
pub struct Engine {
    db: ReadOnlyDatabase,
    snapshot: Mutex<Arc<Catalog>>,
    pub infer: Inference,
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
        // Never initialise or repair an index. Only a closed, independently
        // verified checkpoint owned by this user can be mounted.
        let db = ReadOnlyDatabase::open(state.join("index.redb"))?;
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
            ensure!(c.pending.is_empty() && c.progress.is_empty(), "incomplete");
            ensure!(
                c.cursor == num(&cfg, "cursor")? && c.files.len() as u64 == num(&cfg, "count")?,
                "snapshot"
            );
            for r in c.files.values() {
                let root = &cfg["roots"][field(r, "root")?];
                ensure!(
                    root["query_only"] == true
                        && root["identity"].is_array()
                        && r["eligible"] == false
                        && r["state"] == "ready"
                        && r["content"].is_string(),
                    "scope"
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
            tickets: Mutex::new(BTreeMap::new()),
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
}

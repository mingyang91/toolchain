use super::*;
use base64::Engine as _;
use extract::Features;
use store::{Catalog, Engine};
// A registered pathname can have several logical owners without a second
// directory entry. Count active owners once in the same read snapshot.
type Owners = BTreeMap<(i64, u64), usize>;
fn physical(f: &V) -> Option<(i64, u64)> {
    Some((f["stamp"][0].as_i64()?, f["stamp"][1].as_u64()?))
}
fn owners(c: &Catalog) -> Owners {
    let mut counts = Owners::new();
    for f in c.files.values().filter(|v| v["state"] != "withdrawn") {
        if let Some(key) = physical(f) {
            *counts.entry(key).or_default() += 1
        }
    }
    counts
}
fn independent(f: &V, counts: &Owners) -> bool {
    physical(f).and_then(|key| counts.get(&key)) == Some(&1)
}
fn direct(c: &Catalog, a: &str, b: &str, counts: &Owners) -> Option<V> {
    let l = c.files.get(a)?;
    let r = c.files.get(b)?;
    if a == b || l["state"] != "ready" || r["state"] != "ready" {
        return None;
    }
    let x = l["content"].as_str()?;
    let y = r["content"].as_str()?;
    if c.pending.contains(x) || c.pending.contains(y) {
        return None;
    }
    let mut v = c.edges.get(&format!("{}:{}", x.min(y), x.max(y)))?.clone();
    if x > y {
        compare::invert(&mut v)
    }
    if l["class"] == "live" || r["class"] == "live" {
        v["relation"] = json!("live");
        v["identity"] = json!("unknown");
        v["accepted"] = json!(false)
    }
    let hard = l["stamp"][0] == r["stamp"][0] && l["stamp"][1] == r["stamp"][1];
    let separate = [independent(l, counts), independent(r, counts)];
    let eligible = x == y
        && separate == [true, true]
        && !hard
        && v["identity"] == "same"
        && files::writable(l)
        && files::writable(r);
    // Include the durable event generation. Removing a temporary alias
    // restores independence, never a formerly issued proof.
    let binding = json!({"library":c.library,"a":a,"b":b,"ta":l["token"],"tb":r["token"],"relation":v["relation"],"proof":sha(&serde_json::to_vec(&(&v,eligible,separate,c.revision())).ok()?)});
    v["a"] = json!(a);
    v["b"] = json!(b);
    v["eligible"] = json!(eligible);
    v["binding"] = binding;
    v["hardlink"] = json!(hard);
    v["left"] = c.contents[x]["meta"].clone();
    v["right"] = c.contents[y]["meta"].clone();
    Some(v)
}
fn pairs(c: &Catalog) -> Vec<(String, String)> {
    let mut by: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (name, row) in &c.files {
        if row["state"] == "ready"
            && let Some(k) = row["content"].as_str()
            && !c.pending.contains(k)
        {
            by.entry(k).or_default().push(name)
        }
    }
    let mut list = Vec::new();
    for k in c.edges.keys() {
        let (x, y) = k.split_once(':').unwrap();
        if let (Some(a), Some(b)) = (by.get(x), by.get(y)) {
            for &l in a {
                for &r in b {
                    if x != y || l < r {
                        list.push((l.min(r).to_owned(), l.max(r).to_owned()))
                    }
                }
            }
        }
    }
    list.sort();
    list
}
fn page(c: &Catalog, v: &V) -> Result<usize> {
    let i = v["after"].as_u64().unwrap_or(0) as usize;
    ensure!(
        (i == 0 && v["revision"].is_null()) || v["revision"] == c.revision(),
        "stale"
    );
    Ok(i)
}
// The pending file stays pinned by descriptor. A reference is not a
// pathname, and the browser never supplies the materialization assertion.
pub struct Offer {
    request: V,
    file: fs::File,
    stamp: V,
    expected: Option<V>,
    revision: String,
    item: V,
    deadline: Instant,
}
impl Offer {
    pub fn live(&self) -> bool {
        Instant::now() < self.deadline && self.item["expires_ms"].as_u64().unwrap() > now()
    }
    fn valid(&self, cfg: &V, revision: &str) -> Result<()> {
        ensure!(self.live(), "expired");
        ensure!(self.revision == revision, "stale");
        check_root(cfg, &self.request)?;
        ensure!(
            files::stamp(&self.file.metadata()?)? == self.stamp
                && files::open(cfg, &self.request, false)?.1 == self.stamp,
            "changed"
        );
        Ok(())
    }
}
fn check_root(cfg: &V, v: &V) -> Result<()> {
    let root = &cfg["roots"][field(v, "root")?];
    ensure!(root["query_only"] == true, "denied");
    ensure!(
        files::directory_id(Path::new(field(root, "dir")?))? == root["identity"],
        "changed"
    );
    Ok(())
}
impl Engine {
    pub fn offer(&self, v: &V, g: &Guard) -> Result<V> {
        ensure!(v["reviewed"] == true, "denied");
        check_root(&self.infer.cfg, v)?;
        let rel = field(v, "rel")?;
        let label = rel.rsplit('/').next().context("rel")?;
        ensure!(
            !label.contains('\\') && !label.chars().any(char::is_control),
            "rel"
        );
        let request = json!({"root":v["root"],"rel":rel,"materialized":v["materialized"]});
        let revision = self.catalog()?.revision();
        let (mut file, stamp) = files::open(&self.infer.cfg, &request, false)?;
        ensure!(stamp[7] == 1 && stamp[2] != 0, "denied");
        let expected = if v.get("sha256").is_some() {
            let facts = files::hash(&mut file, g)?;
            ensure!(facts["sha256"] == v["sha256"], "digest");
            Some(facts)
        } else {
            None
        };
        let id = key();
        let item = json!({"ref":id,"label":label,"size":stamp[2],"expires_ms":now()+900000});
        let entry = Offer {
            request,
            file,
            stamp,
            expected,
            revision,
            item: item.clone(),
            deadline: Instant::now() + Duration::from_secs(900),
        };
        let _write = self.writer.lock().unwrap();
        entry.valid(&self.infer.cfg, &self.catalog()?.revision())?;
        g.check()?;
        let mut offers = self.offers.lock().unwrap();
        offers.retain(|_, o| o.live() && o.revision == entry.revision);
        ensure!(offers.len() < 32, "busy");
        offers.insert(id, entry);
        Ok(item)
    }
    pub fn list_offers(&self, seen: &mut BTreeSet<String>, g: &Guard) -> Result<V> {
        seen.clear();
        let _write = self.writer.lock().unwrap();
        let c = self.catalog()?;
        let revision = c.revision();
        let mut offers = self.offers.lock().unwrap();
        offers.retain(|_, o| o.valid(&self.infer.cfg, &revision).is_ok());
        g.check()?;
        seen.extend(offers.keys().cloned());
        let items = offers.values().map(|o| &o.item).collect::<Vec<_>>();
        Ok(json!({"library":c.library,"revision":revision,"items":items}))
    }
    pub fn preflight(&self, v: &V, g: &Guard) -> Result<V> {
        let mut entry = self
            .offers
            .lock()
            .unwrap()
            .remove(field(v, "ref")?)
            .context("expired")?;
        ensure!(v["revision"] == entry.revision, "stale");
        entry.valid(&self.infer.cfg, &self.catalog()?.revision())?;
        let bounded = Guard {
            end: g.end.min(entry.deadline),
            cancel: g.cancel.clone(),
        };
        let g = &bounded;
        // An expected digest was checked upon issue. Otherwise hash just
        // once, at claim. Both paths use the same still-open descriptor.
        let facts = match entry.expected.take() {
            Some(facts) => facts,
            None => files::hash(&mut entry.file, g)?,
        };
        let mut raw = self.query_file(
            &entry.request,
            g,
            None,
            &mut entry.file,
            &entry.stamp,
            facts,
        )?;
        let c = self.catalog()?;
        entry.valid(&self.infer.cfg, &c.revision())?;
        ensure!(raw["revision"] == entry.revision, "stale");
        g.check()?;
        let mut hits = raw["hits"].take();
        for h in hits.as_array_mut().context("hits")? {
            h.as_object_mut().context("hit")?.retain(|k, _| {
                matches!(
                    k.as_str(),
                    "b" | "state"
                        | "identity"
                        | "relation"
                        | "accepted"
                        | "score"
                        | "pdq"
                        | "sscd"
                        | "inliers"
                        | "routes"
                        | "segments"
                        | "ambiguous"
                        | "still"
                        | "audio"
                        | "coverage_q"
                        | "coverage_r"
                        | "gaps"
                        | "gaps_r"
                        | "bytes"
                        | "jpeg_reconstruction"
                        | "sampled"
                )
            });
            h["eligible"] = json!(false);
        }
        Ok(
            json!({"library":c.library,"revision":entry.revision,"status":raw["status"],"identity":raw["identity"],"hits":hits}),
        )
    }
    fn issue(&self, v: &mut V, c: &Catalog, owner: &str) {
        if v["accepted"] != true || v["frames"].as_array().is_none_or(Vec::is_empty) {
            return;
        }
        let Some(file) = v["b"].as_str().and_then(|id| c.files.get(id)) else {
            return;
        };
        let mut tickets = self.tickets.lock().unwrap();
        tickets.retain(|_, r| r["expires"].as_u64().unwrap() > now());
        if tickets.len() >= 2048 {
            tickets.pop_first();
        }
        let t = key();
        tickets.insert(t.clone(),json!({"binding":v["binding"],"b":v["b"],"tb":file["token"],"revision":c.revision(),"frames":v["frames"],"owner":owner,"expires":now()+600000,"relation":v["relation"]}));
        v["ticket"] = json!(t)
    }
    pub fn revoke(&self, owner: &str) {
        self.tickets
            .lock()
            .unwrap()
            .retain(|_, r| r["owner"] != owner)
    }
    pub fn groups(&self, v: &V, owner: &str, g: &Guard) -> Result<V> {
        let c = self.catalog()?;
        let i = page(&c, v)?;
        let list = pairs(&c);
        let counts = owners(&c);
        let mut joined: BTreeMap<String, String> = BTreeMap::new();
        for (a, b) in &list {
            if let Some(e) = direct(&c, a, b, &counts)
                && e["identity"] == "same"
            {
                let x = joined.entry(a.clone()).or_insert(a.clone()).clone();
                let y = joined.entry(b.clone()).or_insert(b.clone()).clone();
                if x != y {
                    let min = x.clone().min(y.clone());
                    for id in joined.values_mut() {
                        if *id == x || *id == y {
                            *id = min.clone()
                        }
                    }
                }
            }
        }
        let members=joined.iter().map(|(f,id)|json!({"component":id,"file":f,"token":c.files[f]["token"],"state":c.files[f]["state"]})).collect::<Vec<_>>();
        if v["op"] == "members" {
            ensure!(i <= members.len(), "page");
            let end = members.len().min(i + 256);
            return Ok(
                json!({"complete":c.pending.is_empty(),"pending":c.pending.len(),"members":&members[i..end],"revision":c.revision(),"next":(end<members.len()).then_some(end),"total":members.len()}),
            );
        }
        let mut parts = BTreeMap::new();
        if members.len() <= 256 {
            for m in &members {
                parts
                    .entry(m["component"].as_str().unwrap())
                    .or_insert_with(Vec::new)
                    .push(m)
            }
        }
        ensure!(i <= list.len(), "page");
        let mut rows = Vec::new();
        let mut used = 0;
        for (a, b) in list.iter().skip(i).take(32) {
            g.check()?;
            let mut e = direct(&c, a, b, &counts).context("stale")?;
            if !c.pending.is_empty() {
                e["eligible"] = json!(false)
            }
            if e["eligible"] == true
                && (files::recheck(&self.infer.cfg, &c.files[a], g).is_err()
                    || files::recheck(&self.infer.cfg, &c.files[b], g).is_err())
            {
                e["eligible"] = json!(false);
                e["blocked"] = json!("changed")
            } else {
                self.issue(&mut e, &c, owner)
            }
            used += serde_json::to_vec(&e)?.len();
            if used > 350000 && !rows.is_empty() {
                break;
            }
            rows.push(e)
        }
        let end = i + rows.len();
        Ok(
            json!({"complete":c.pending.is_empty(),"pending":c.pending.len(),"groups":rows,"revision":c.revision(),"next":(end<list.len()).then_some(end),"total":list.len(),"components":parts.into_values().collect::<Vec<_>>(),"members_paged":members.len()>256}),
        )
    }
    pub fn review(&self, v: &V, native: bool, owner: &str, g: &Guard) -> Result<V> {
        let _write = self.writer.lock().unwrap();
        let c = self.catalog()?;
        ensure!(
            (!native && v["revision"].is_null()) || v["revision"] == c.revision(),
            "stale"
        );
        let preview = v["op"] == "preview";
        ensure!(
            v.get("binding").is_none() || (!preview && v.get("ticket").is_none()),
            "denied"
        );
        let t = if !preview && v["binding"].is_object() {
            json!({"binding":v["binding"]})
        } else {
            let t = self
                .tickets
                .lock()
                .unwrap()
                .get(field(v, "ticket")?)
                .cloned()
                .context("expired")?;
            ensure!(
                t["owner"] == owner && num(&t, "expires")? > now(),
                "expired"
            );
            ensure!(t["revision"] == c.revision(), "stale");
            t
        };
        let binding = &t["binding"];
        let counts = owners(&c);
        let mut row = if binding.is_object() {
            let e =
                direct(&c, field(binding, "a")?, field(binding, "b")?, &counts).context("stale")?;
            ensure!(&e["binding"] == binding, "stale");
            e
        } else {
            let b = field(&t, "b")?;
            ensure!(
                c.files
                    .get(b)
                    .is_some_and(|r| r["token"] == t["tb"] && r["state"] == "ready"),
                "stale"
            );
            json!({"a":null,"b":b,"eligible":false,"frames":t["frames"],"relation":t["relation"]})
        };
        if !c.pending.is_empty() {
            row["eligible"] = json!(false)
        }
        let mut current = BTreeMap::new();
        let mut local = Vec::new();
        for side in ["a", "b"] {
            if let Some(id) = row[side].as_str() {
                let file = &c.files[id];
                current.insert(side, files::recheck(&self.infer.cfg, file, g)?);
                let mut verified = file.clone();
                let shared = !independent(file, &counts);
                let manual = !shared
                    && files::writable(file)
                    && row["relation"] != "jpeg"
                    && row["identity"] == "same"
                    && c.pending.is_empty()
                    && row["accepted"] == true
                    && row["binding"].is_object();
                row["manual"][side] = json!({"allowed":manual,"reason":if manual{""}else if shared{"shared_file"}else if row["relation"]=="jpeg"{"reversible_jpeg"}else if !files::writable(file){"file_policy"}else{"relation"}});
                verified["can_isolate"] = json!(files::writable(file) && row["eligible"] == true);
                verified["blocked"] = json!(if shared {
                    "shared_file"
                } else if !files::writable(file) {
                    "file_policy"
                } else if row["eligible"] != true {
                    "relation"
                } else {
                    ""
                });
                local.push(verified);
            }
        }
        if preview {
            let side = field(v, "side")?;
            let i = num(v, "frame")? as usize;
            let file = current.get_mut(side).context("side")?;
            let ms = row["frames"][i][usize::from(side == "b")]
                .as_i64()
                .context("frame")?;
            let mut jpg = Vec::new();
            let opt = input::Options {
                video: true,
                audio: false,
                vt: false,
                refine: false,
                preview: Some(ms),
                range: None,
            };
            input::decode(file, opt, g, |t, im, _, _| {
                // Tickets authorise a measured presentation timestamp. A
                // seek that skips it cannot substitute a frame across a cut.
                ensure!(t == ms, "frame");
                image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpg, 80)
                    .encode_image(&im)?;
                Ok(())
            })?;
            ensure!(!jpg.is_empty() && jpg.len() <= 360 * 1024, "frame");
            for r in &local {
                ensure!(
                    files::open(&self.infer.cfg, r, true)?.1 == r["stamp"],
                    "stale"
                )
            }
            g.check()?;
            return Ok(json!({"ms":ms,"jpeg":B64.encode(jpg)}));
        }
        for r in &local {
            ensure!(
                files::open(&self.infer.cfg, r, true)?.1 == r["stamp"],
                "stale"
            )
        }
        self.issue(&mut row, &c, owner);
        row["valid"] = json!(true);
        row["revision"] = json!(c.revision());
        row["library"] = json!(c.library);
        if !native {
            row["files"] = json!(local)
        }
        Ok(row)
    }
    pub fn query(&self, v: &V, g: &Guard, owner: &str) -> Result<V> {
        let (mut src, stamp) = files::open(&self.infer.cfg, v, false)?;
        let facts = files::hash(&mut src, g)?;
        self.query_file(v, g, Some(owner), &mut src, &stamp, facts)
    }
    fn query_file(
        &self,
        v: &V,
        g: &Guard,
        owner: Option<&str>,
        src: &mut fs::File,
        stamp: &V,
        facts: V,
    ) -> Result<V> {
        let k = field(&facts, "sha256")?;
        let c = self.catalog()?;
        let cached = c.contents.contains_key(k);
        let key = format!("{k}-{}-{}", v["video"] != false, v["audio"] != false);
        let mut recent = false;
        let (mut q, mut meta) = if cached {
            (
                self.detailed(k, self.features(k)?)?.as_ref().clone(),
                c.contents[k]["meta"].clone(),
            )
        } else if let Some(res) = self.cached(&key) {
            recent = true;
            res
        } else {
            let (f, m) =
                self.infer
                    .run(src, store::opts(v, &self.infer.cfg), g, Vec::new(), |_| {
                        Ok(())
                    })?;
            self.cache(key, &f, &m);
            (f, m)
        };
        drop(c);
        if v["audio"] == false {
            q.sounds.clear()
        }
        if v["video"] == false {
            q.frames.clear();
            q.ranges.clear()
        }
        ensure!(
            files::open(&self.infer.cfg, v, false)?.1 == *stamp,
            "changed"
        );
        meta["size"] = facts["size"].clone();
        if recent {
            meta.as_object_mut().unwrap().remove("timing_us");
        }
        let start = Instant::now();
        let mut out = self.search(&q, meta, Some(k), owner, g)?;
        out["search_us"] = json!(start.elapsed().as_micros());
        out["reused"] = json!(cached);
        out["cached"] = json!(recent);
        Ok(out)
    }
    pub fn search(
        &self,
        q: &Features,
        meta: V,
        k: Option<&str>,
        owner: Option<&str>,
        g: &Guard,
    ) -> Result<V> {
        let c = self.catalog()?;
        let mut results = Vec::new();
        let mut visual = false;
        // Keep catalog order within each content, including every alias.
        // The mapping and status checks use the same read snapshot.
        let mut by_content = BTreeMap::<&str, Vec<&String>>::new();
        for (id, row) in &c.files {
            if let Some(key) = row["content"].as_str() {
                by_content.entry(key).or_default().push(id);
            }
        }
        // Compare every compact row. Keep all potential matches and
        // enough weaker rows for the ten diagnostic positions. Dismissed
        // stills never affect the decision merely because the library grew.
        let mut work = Vec::new();
        let mut weak = Vec::new();
        for other in self.ordered(&c, q)? {
            g.check()?;
            if q.image {
                let f = self.features(&other)?;
                visual |= f.visual();
                if k != Some(other.as_str())
                    && q.jpeg != other
                    && k != Some(f.jpeg.as_str())
                    && let Some(score) = compare::far_score(q, &f)
                {
                    let file = by_content[other.as_str()][0];
                    weak.push((score, file, other));
                    continue;
                }
            }
            work.push((other, true));
        }
        if weak.len() > 10 {
            weak.select_nth_unstable_by(10, |a, b| b.0.total_cmp(&a.0).then(a.1.cmp(b.1)));
            weak.truncate(10);
        }
        work.extend(weak.into_iter().map(|(_, _, k)| (k, false)));
        for (other, possible) in work {
            g.check()?;
            let r = self.features(&other)?;
            visual |= r.visual();
            let r = if possible && q.image && r.image && k != Some(other.as_str()) {
                self.detailed(&other, r)?
            } else {
                r
            };
            let mut hit = compare::compare(
                q,
                &r,
                k == Some(&other),
                q.jpeg == other || k == Some(&r.jpeg),
                k.is_none(),
                g,
            )?;
            hit["eligible"] = json!(false);
            hit["left"] = meta.clone();
            hit["right"] = c.contents[&other]["meta"].clone();
            let ids = by_content.get(other.as_str()).context("catalog")?;
            let chosen = if hit["accepted"] == true || hit["routes"]["audio"] == "match" {
                ids.iter().copied().find(|id| {
                    let f = &c.files[*id];
                    files::open(&self.infer.cfg, f, true)
                        .is_ok_and(|(_, stamp)| stamp == f["stamp"])
                })
            } else {
                Some(ids[0])
            };
            let first = chosen.unwrap_or(ids[0]);
            hit["b"] = json!(first);
            hit["a"] = V::Null;
            hit["files"] = json!(ids);
            hit["state"] = c.files[first]["state"].clone();
            if chosen.is_none() {
                hit["state"] = json!("unverified");
                hit["accepted"] = json!(false);
                hit["identity"] = json!("unknown");
                hit["relation"] = json!("unknown")
            }
            results.push(hit)
        }
        // Different library excerpts may share all the observed periodic frames.
        // A unique local offset is insufficient if it has no independent support.
        if k.is_none() {
            let mut uncertain = Vec::new();
            for h in &results {
                if let Some(set) = h["ambiguous"].as_array() {
                    for s in set {
                        uncertain.push((
                            s["q"].clone(),
                            s["orientation"].clone(),
                            s["votes"].as_u64().unwrap_or(0),
                        ))
                    }
                }
            }
            for h in &mut results {
                let Some(segs) = h["segments"].as_array() else {
                    continue;
                };
                if segs.is_empty()
                    || !segs.iter().all(|s| {
                        s["joint"] == true
                            && uncertain.iter().any(|(span, dir, n)| {
                                s["orientation"] == *dir
                                    && s["votes"].as_u64().unwrap_or(0) <= *n
                                    && span[0].as_i64().unwrap()
                                        <= s["q"][0].as_i64().unwrap() + 100
                                    && span[1].as_i64().unwrap()
                                        >= s["q"][1].as_i64().unwrap() - 100
                            })
                    })
                {
                    continue;
                }
                h["ambiguous"] = h["segments"].take();
                h["segments"] = json!([]);
                h["frames"] = json!([]);
                h["gaps"] = h["coverage_q"].clone();
                h["gaps_r"] = h["coverage_r"].clone();
                h["relation"] = json!("unknown");
                h["accepted"] = json!(false);
                h["ambiguity"] = json!("shared_windows");
            }
        }
        let covered = |v: &V| {
            v["segments"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|s| s["q"][1].as_i64().unwrap() - s["q"][0].as_i64().unwrap())
                .sum::<i64>()
        };
        results.sort_by(|a, b| {
            b["accepted"]
                .as_bool()
                .cmp(&a["accepted"].as_bool())
                .then_with(|| {
                    if a["accepted"] == false {
                        (b["routes"]["audio"] == "match").cmp(&(a["routes"]["audio"] == "match"))
                    } else {
                        std::cmp::Ordering::Equal
                    }
                })
                .then_with(|| {
                    b["score"]
                        .as_f64()
                        .partial_cmp(&a["score"].as_f64())
                        .unwrap()
                })
                .then_with(|| covered(b).cmp(&covered(a)))
                .then_with(|| b["bytes"].as_bool().cmp(&a["bytes"].as_bool()))
                .then_with(|| (b["identity"] == "same").cmp(&(a["identity"] == "same")))
                .then_with(|| {
                    (b["routes"]["audio"] == "match").cmp(&(a["routes"]["audio"] == "match"))
                })
                .then_with(|| a["b"].as_str().cmp(&b["b"].as_str()))
        });
        results.truncate(10);
        for h in &mut results {
            if let Some(owner) = owner
                && h["state"] == "ready"
                && h["accepted"] == true
            {
                self.issue(h, &c, owner)
            }
        }
        let same = results.iter().any(|r| r["identity"] == "same");
        let status = if !q.visual() || !visual && !results.is_empty() {
            "no_visual"
        } else if results.iter().any(|r| r["accepted"] == true) {
            "matched"
        } else if !q.image
            && (q.frames.len() < 4
                || q.ranges.iter().all(|w| w[1] - w[0] < 1500)
                || q.frames
                    .iter()
                    .all(|f| f.hashes[0] == q.frames[0].hashes[0]))
            || results.iter().any(|r| {
                r["still"].is_object() || r["ambiguous"].as_array().is_some_and(|a| !a.is_empty())
            })
            || results.iter().any(|r| r["state"] == "unverified")
        {
            "insufficient"
        } else {
            "no_match"
        };
        Ok(
            json!({"identity":if same{"same"}else{"unknown"},"status":status,"hits":results,"meta":meta,"revision":c.revision()}),
        )
    }
}

use super::*;
use base64::Engine as _;
use extract::Features;
use store::{Catalog, Engine};
impl Engine {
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
    pub fn review(&self, v: &V, owner: &str, g: &Guard) -> Result<V> {
        let c = self.catalog()?;
        ensure!(v["revision"] == c.revision(), "stale");
        let preview = v["op"] == "preview";
        ensure!(v.get("binding").is_none(), "denied");
        let t = {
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
        ensure!(t["binding"].is_null(), "denied");
        let mut row = {
            let b = field(&t, "b")?;
            ensure!(
                c.files
                    .get(b)
                    .is_some_and(|r| r["token"] == t["tb"] && r["state"] == "ready"),
                "stale"
            );
            json!({"a":null,"b":b,"eligible":false,"frames":t["frames"],"relation":t["relation"]})
        };
        let file = &c.files[field(&row, "b")?];
        let mut verified = files::recheck(&self.infer.cfg, file, g)?;
        if preview {
            ensure!(v["side"] == "b", "denied");
            let i = num(v, "frame")? as usize;
            let ms = row["frames"][i][1].as_i64().context("frame")?;
            let mut jpg = Vec::new();
            let opt = input::Options {
                video: true,
                audio: false,
                vt: false,
                refine: false,
                preview: Some(ms),
                range: None,
            };
            input::decode(&mut verified, opt, g, |t, im, _, _| {
                // Tickets authorise a measured presentation timestamp. A
                // seek that skips it cannot substitute a frame across a cut.
                ensure!(t == ms, "frame");
                image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpg, 80)
                    .encode_image(&im)?;
                Ok(())
            })?;
            ensure!(!jpg.is_empty() && jpg.len() <= 360 * 1024, "frame");
            ensure!(
                files::open(&self.infer.cfg, file)?.1 == file["stamp"],
                "stale"
            );
            g.check()?;
            return Ok(json!({"ms":ms,"jpeg":B64.encode(jpg)}));
        }
        ensure!(
            files::open(&self.infer.cfg, file)?.1 == file["stamp"],
            "stale"
        );
        g.check()?;
        row["valid"] = json!(true);
        row["revision"] = json!(c.revision());
        row["library"] = json!(c.library);
        row["files"] = json!([file]);
        Ok(row)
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
            if !q.image && !r.image && k.is_none() {
                hit["subject"] = json!(other);
            }
            hit["eligible"] = json!(false);
            hit["left"] = meta.clone();
            hit["right"] = c.contents[&other]["meta"].clone();
            let ids = by_content.get(other.as_str()).context("catalog")?;
            let chosen = if hit["accepted"] == true || hit["routes"]["audio"] == "match" {
                ids.iter().copied().find(|id| {
                    let f = &c.files[*id];
                    files::open(&self.infer.cfg, f).is_ok_and(|(_, stamp)| stamp == f["stamp"])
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
        let (signals, competition) = signals(&results);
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
            json!({"identity":if same{"same"}else{"unknown"},"status":status,"signals":signals,"competition":competition,"hits":results,"meta":meta,"revision":c.revision()}),
        )
    }
}

// results is per content, prior to the public ten-row limit. Never issue
// a ticket in this channel. The regular verdict is checked independently.
fn signals(rows: &[V]) -> (Vec<V>, usize) {
    let mut list = Vec::new();
    let mut seen = BTreeSet::new();
    for h in rows {
        let Some(subject) = h["subject"].as_str() else {
            continue;
        };
        let mut v = h["hint"].clone();
        if v.is_null() {
            let Some(seg) = h["segments"]
                .as_array()
                .and_then(|ss| ss.iter().find(|s| s["votes"].as_u64().unwrap_or(0) >= 2))
            else {
                continue;
            };
            let Some(rate) = seg["scale"].as_f64() else {
                continue;
            };
            let offset = seg["r"][0].as_f64().unwrap() - seg["q"][0].as_f64().unwrap() * rate;
            v = json!({"span":seg["q"],"direction":seg["orientation"],"rate":rate,"offset":offset.round() as i64,"support":seg["votes"]});
        }
        if !seen.insert(subject) {
            continue;
        }
        v["subject"] = json!(subject);
        v["unverified"] = json!(h["state"] == "unverified");
        v["ambiguous"] = json!(
            !h["ambiguity"].is_null()
                || h["still"].is_object()
                || h["ambiguous"].as_array().is_some_and(|a| !a.is_empty())
        );
        list.push(v);
    }
    let count = list.len();
    list.sort_by_key(|s| std::cmp::Reverse(s["support"].as_u64().unwrap_or(0)));
    list.truncate(12);
    (list, count)
}
#[test]
fn competition_precedes_truncation() {
    let mut rows = (0..17)
        .map(|i| json!({"subject":i.to_string(),"hint":{"support":2}}))
        .collect::<Vec<_>>();
    rows.push(rows[0].clone());
    let (list, count) = signals(&rows);
    assert_eq!((list.len(), count), (12, 17));
    assert!(list.iter().all(|s| s.get("ticket").is_none()));
}

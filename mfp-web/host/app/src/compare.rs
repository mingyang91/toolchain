use super::*;
use audiofp::{PanakoFingerprint, PanakoHash, WangFingerprint, WangHash, matching::*};
use extract::{Features, Frame, Sound};
use purevision_core::Point2f;
use purevision_features::*;
fn dot(a: &[i8], b: &[i8]) -> i32 {
    #[cfg(target_arch = "aarch64")]
    unsafe {
        use std::arch::aarch64::*;
        let mut sum = vdupq_n_s32(0);
        for (x, y) in a.chunks_exact(16).zip(b.chunks_exact(16)) {
            let u = vld1q_s8(x.as_ptr());
            let v = vld1q_s8(y.as_ptr());
            sum = vpadalq_s16(sum, vmull_s8(vget_low_s8(u), vget_low_s8(v)));
            sum = vpadalq_s16(sum, vmull_high_s8(u, v));
        }
        vaddvq_s32(sum)
    }
    #[cfg(not(target_arch = "aarch64"))]
    {
        a.iter().zip(b).map(|(&x, &y)| x as i32 * y as i32).sum()
    }
}
fn local_conflict(a: &Frame, b: &Frame, o: usize) -> bool {
    if a.edges.len() != 3136 || b.edges.len() != 3136 {
        return true;
    }
    let reverse = |v: u8| (v >> 1) | ((v & 1) << 1);
    let mut mask = [0u8; 3136];
    for (i, &v) in a.edges.iter().enumerate() {
        let (mut x, mut y) = (i % 56, i / 56);
        let (mut dx, mut dy) = (v & 3, (v >> 2) & 3);
        if o >= 4 {
            x = 55 - x;
            dx = reverse(dx)
        }
        for _ in 0..o % 4 {
            (x, y) = (55 - y, x);
            (dx, dy) = (reverse(dy), dx)
        }
        let target = b.edges[y * 56 + x];
        let mapped = (v & 240) | (dy << 2) | dx;
        let change = target ^ mapped;
        if (change & (change >> 1) & 85) != 0 {
            mask[y * 56 + x] = 1
        }
    }
    for y in 0..=52 {
        for x in 0..=52 {
            let count = (y..y + 4)
                .map(|row| mask[row * 56 + x..row * 56 + x + 4].iter().sum::<u8>())
                .sum::<u8>();
            if count >= 5 {
                return true;
            }
        }
    }
    false
}
fn geom(a: &Frame, b: &Frame, mirror: bool) -> usize {
    // Only proceed when several distinctive descriptors vote for the same
    // coarse scale and displacement. Generic corners are poor evidence.
    let mut matches = Vec::new();
    for x in a.orb.iter().step_by((a.orb.len() / 32).max(1)) {
        let (mut first, mut second) = (257, 257);
        let mut nearest = None;
        for y in &b.orb {
            let d =
                x.2.iter()
                    .zip(&y.2)
                    .map(|(u, v)| (u ^ v).count_ones())
                    .sum::<u32>();
            if d < first {
                second = first;
                first = d;
                nearest = Some(y)
            } else if d < second {
                second = d
            }
        }
        if first <= 60
            && first * 5 < second * 4
            && let Some(y) = nearest
        {
            matches.push((x, y))
        }
    }
    let mut confirmed = false;
    for &(a, b) in &matches {
        for scale in [0.5, 0.66, 0.8, 1.0, 1.2, 1.5, 2.] {
            if matches
                .iter()
                .filter(|(x, y)| {
                    ((x.0 - a.0) * scale - (y.0 - b.0)).abs() < 38.
                        && ((x.1 - a.1) * scale - (y.1 - b.1)).abs() < 38.
                })
                .take(3)
                .count()
                >= 3
            {
                confirmed = true;
                break;
            }
        }
        if confirmed {
            break;
        }
    }
    if !confirmed {
        return 0;
    }
    let descriptors = |f: &Frame| {
        f.orb
            .iter()
            .map(|x| BinaryDescriptor { words: x.2 })
            .collect::<Vec<_>>()
    };
    let m = match_hamming_cross_check(&descriptors(a), &descriptors(b), 60);
    if m.len() < 10 {
        return 0;
    }
    let pts = |f: &Frame, q: bool| {
        m.iter()
            .map(|x| {
                let v = f.orb[if q { x.query_idx } else { x.train_idx }];
                Point2f::new(v.0, v.1)
            })
            .collect::<Vec<_>>()
    };
    let (x, y) = (pts(a, true), pts(b, false));
    let Ok(Some(h)) = find_homography(&x, &y, RansacParams::default()) else {
        return 0;
    };
    // A dominant, coherent registration must explain even the less distinctive
    // matches. A good fit of only the common background is insufficient.
    if h.inlier_count * 4 < m.len() * 3 {
        return 0;
    }
    for points in [&x, &y] {
        let cells = points
            .iter()
            .zip(&h.inliers)
            .filter(|p| *p.1)
            .map(|(p, _)| (p.x as i32 / 56, p.y as i32 / 56))
            .collect::<BTreeSet<_>>();
        if cells.len() < 4 {
            return 0;
        }
    }
    // Near-identity geometry also occurs in adjacent exposures. Only count
    // geometric proof of cropping when the footprint has actually changed.
    let corners = [(0., 0.), (384., 0.), (384., 384.), (0., 384.)];
    let Some(v) = corners
        .iter()
        .map(|&(x, y)| h.homography.apply(Point2f::new(x, y)))
        .collect::<Option<Vec<_>>>()
    else {
        return 0;
    };
    let area = (0..4)
        .map(|i| v[i].x * v[(i + 1) % 4].y - v[i].y * v[(i + 1) % 4].x)
        .sum::<f32>()
        .abs()
        / (2. * 384. * 384.);
    if !area.is_finite() || !(0.15..=6.0).contains(&area) || (0.94..=1.06).contains(&area) {
        return 0;
    }
    // Test projected patches away from the ORB matches too. A moving
    // foreground can have hundreds of perfectly registered background points.
    let mut cells = [(0u32, 0u32); 196];
    for y in 1..55usize {
        for x in 1..55usize {
            let p = Point2f::new((x as f32 + 0.5) * 384. / 56., (y as f32 + 0.5) * 384. / 56.);
            let Some(t) = h.homography.apply(p) else {
                continue;
            };
            let i = (t.x * 56. / 384.) as usize;
            let j = (t.y * 56. / 384.) as usize;
            if !(1..55).contains(&i) || !(1..55).contains(&j) {
                continue;
            }
            let mut origin = a.edges[56 * y + if mirror { 55 - x } else { x }];
            if mirror {
                origin = (origin & 252) | ((origin & 1) << 1) | ((origin & 2) >> 1)
            }
            let change = origin ^ b.edges[j * 56 + i];
            let cell = &mut cells[y / 4 * 14 + x / 4];
            cell.0 += ((change & (change >> 1) & 85) != 0) as u32;
            cell.1 += 1;
        }
    }
    // Allow isolated sign flips from resampling. Dense reversals in a
    // projected patch contradict a coherent crop despite good corner matches.
    // Only a fully projected cell is a comparable patch. The boundary
    // of a real crop has no corresponding neighbours outside the footprint.
    if cells.iter().any(|&(bad, n)| n == 16 && bad * 2 >= n) {
        return 0;
    }
    h.inlier_count
}
fn sound(q: &Sound, r: &Sound, bytes: bool) -> Option<V> {
    // Both sets must independently exist and agree, timestamps included.
    // Self alignment has no competing-offset prominence measurement.
    if bytes && q.start == r.start && q.end == r.end && q.wang == r.wang && q.panako == r.panako {
        let (route, votes) = if q.panako.len() > q.wang.len() {
            ("panako", q.panako.len())
        } else {
            ("wang", q.wang.len())
        };
        if votes == 0 {
            return None;
        }
        return Some(
            json!({"route":route,"votes":votes,"prominence":null,"exact_fingerprint":true,
            "score":1.0,"scale":1.0,"q":[q.start,q.end],"r":[r.start,r.end],
            "accepted":votes>=8&&q.end-q.start>=2000}),
        );
    }
    let w = |s: &Sound| WangFingerprint {
        frames_per_sec: 62.5,
        hashes: s
            .wang
            .iter()
            .map(|&(hash, t_anchor)| WangHash { hash, t_anchor })
            .collect(),
    };
    let p = |s: &Sound| PanakoFingerprint {
        frames_per_sec: 62.5,
        hashes: s
            .panako
            .iter()
            .map(|&(hash, t_anchor, t_b, t_c)| PanakoHash {
                hash,
                t_anchor,
                t_b,
                t_c,
            })
            .collect(),
    };
    let a = WangMatcher::new(WangMatchConfig {
        min_votes: 1,
        min_score: 0.,
        min_prominence: 0.,
        ..Default::default()
    })
    .match_one(&w(q), &w(r));
    let b = PanakoMatcher::new(PanakoMatchConfig {
        min_votes: 1,
        min_score: 0.,
        min_prominence: 0.,
        ..Default::default()
    })
    .match_one(&p(q), &p(r));
    let (m, k) = if b.votes > a.votes {
        (b, "panako")
    } else {
        (a, "wang")
    };
    if m.votes == 0 {
        return None;
    }
    let s = 1. / m.time_scale as f64;
    let offset = m.offset.ms as f64 + r.start as f64 - q.start as f64 * s;
    let lo = q.start.max(((r.start as f64 - offset) / s).round() as i64);
    let hi = q.end.min(((r.end as f64 - offset) / s).round() as i64);
    if lo >= hi {
        return None;
    }
    let map = |t: i64| (s * t as f64 + offset).round() as i64;
    Some(
        json!({"route":k,"votes":m.votes,"prominence":m.prominence,"score":m.score,"scale":s,"q":[lo,hi],"r":[map(lo),map(hi)],"accepted":m.votes>=8 && m.prominence>=1. && hi-lo>=2000}),
    )
}
#[derive(Clone, Copy)]
struct Point {
    q: i64,
    r: i64,
    d: u32,
    cos: f32,
    o: usize,
    crop: bool,
    geometric: bool,
    score: f32,
}
fn pair(a: &Frame, b: &Frame) -> Point {
    let dist = |x: &[u8; 32], y: &[u8; 32]| {
        let a = u128::from_ne_bytes(x[..16].try_into().unwrap())
            ^ u128::from_ne_bytes(y[..16].try_into().unwrap());
        let b = u128::from_ne_bytes(x[16..].try_into().unwrap())
            ^ u128::from_ne_bytes(y[16..].try_into().unwrap());
        a.count_ones() + b.count_ones()
    };
    let (mut d, mut o) = a
        .hashes
        .iter()
        .enumerate()
        .map(|(i, h)| (dist(h, &b.hashes[0]), i))
        .min()
        .unwrap();
    let mut crop = false;
    if d > 25 {
        for (i, h) in a.hashes.iter().enumerate() {
            for other in &b.crops {
                let e = dist(h, other);
                if e < d {
                    d = e;
                    o = i;
                    crop = true
                }
            }
        }
        for h in &a.crops {
            let e = dist(h, &b.hashes[0]);
            if e < d {
                d = e;
                o = 0;
                crop = true
            }
        }
    }
    let cos = if a.vec.is_empty() {
        -1.
    } else {
        (dot(&a.vec, &b.vec) as f32 / (a.norm * b.norm).max(1.)).clamp(-1., 1.)
    };
    let score = (1. - d as f32 / 150.).max(cos).clamp(0., 1.);
    Point {
        q: a.t,
        r: b.t,
        d,
        cos,
        o,
        crop,
        geometric: false,
        score,
    }
}
// Compare both handedness assignments. A repeated texture can inflate
// all four overlaps. The difference between the two assignments cancels
// this common component. Shortlisting alone never establishes a hit.
fn local_candidate(a: &[u64], b: &[u64]) -> bool {
    if a.len() != 384 || b.len() != 384 {
        return true;
    }
    const BINS: f32 = 3. * 4096.;
    let (l, lm) = a.split_at(192);
    let (r, rm) = b.split_at(192);
    let count = |x: &[u64]| x.iter().map(|word| word.count_ones()).sum::<u32>() as f32;
    let [nl, nm, nr, nt] = [l, lm, r, rm].map(count);
    if nl.min(nm).min(nr).min(nt) < 90. {
        return true;
    }
    let overlap = |x: &[u64], y: &[u64], u: f32, v: f32| {
        let common = x
            .iter()
            .zip(y)
            .map(|(a, b)| (a & b).count_ones())
            .sum::<u32>() as f32;
        (common - u * v / BINS) / (u * v).sqrt()
    };
    let normal = overlap(l, r, nl, nr);
    let both = overlap(lm, rm, nm, nt);
    let left = overlap(lm, r, nm, nr);
    let right = overlap(l, rm, nl, nt);
    // Conservative second route for crops. Scale by the sketch size,
    // independent of the population or arrival order of the library.
    let contrast = ((normal + both) - (left + right)).abs() * 0.5;
    normal.max(both).max(left).max(right) >= 0.45 || contrast >= 2. / BINS.sqrt()
}
// Only pure still pairs can be dismissed here. Use the same symmetric
// rule regardless of arrival order. Exclude exact and reconstructed
// identities at the call site before testing the visual signals.
pub fn far_score(q: &Features, r: &Features) -> Option<f32> {
    if !q.image
        || !r.image
        || q.frames.len() != 1
        || r.frames.len() != 1
        || !q.fine.is_empty()
        || !r.fine.is_empty()
        || !q.sounds.is_empty()
        || !r.sounds.is_empty()
    {
        return None;
    }
    if !q.visual() || !r.visual() {
        return Some(0.);
    }
    let a = &q.frames[0];
    let b = &r.frames[0];
    let p = pair(a, b);
    if p.d <= 68 || p.cos >= 0.80 || pair(b, a).d <= 68 || local_candidate(&q.sketch, &r.sketch) {
        return None;
    }
    Some(p.score)
}
fn fit(points: &[Point]) -> (f64, f64) {
    let n = points.len() as f64;
    let x = points.iter().map(|p| p.q as f64).sum::<f64>() / n;
    let y = points.iter().map(|p| p.r as f64).sum::<f64>() / n;
    let xy = points
        .iter()
        .map(|p| (p.q as f64 - x) * (p.r as f64 - y))
        .sum::<f64>();
    let xx = points.iter().map(|p| (p.q as f64 - x).powi(2)).sum::<f64>();
    let s = if xx < 1. { 1. } else { xy / xx };
    (s, y - s * x)
}
fn runs(
    points: Vec<Point>,
    range: [i64; 2],
    duration: i64,
    segs: &mut Vec<V>,
    frames: &mut Vec<[i64; 2]>,
) {
    // A persistent offset step with strong anchors on both sides is an edit,
    // even if a straight line fitted across it would have small residuals.
    let stable = |v: &[Point]| {
        v.iter().all(|p| {
            p.d <= 30 && !p.crop && p.o == v[0].o && (p.r - p.q - (v[0].r - v[0].q)).abs() <= 80
        }) && v
            .windows(2)
            .all(|w| (350..=650).contains(&(w[1].q - w[0].q)))
    };
    // Distinct clocks may both be present for a duplicated interval. Split
    // exact offset bands before fitting to avoid smearing a cut into drift.
    if points.len() >= 8 && points.iter().all(|p| p.d <= 30 && !p.crop) {
        let mut bands = BTreeMap::<i64, Vec<Point>>::new();
        for p in &points {
            bands
                .entry((p.r - p.q + 60).div_euclid(120))
                .or_default()
                .push(*p);
        }
        // Consecutive offset bins also arise from continuous speed change.
        // Require separated plateaus, never split a smooth progression.
        if bands.len() > 1
            && bands
                .keys()
                .zip(bands.keys().skip(1))
                .all(|(x, y)| y - x >= 3)
            && bands.values().filter(|v| v.len() >= 4).count() >= 2
            && bands
                .values()
                .all(|v| v.windows(2).any(|w| w[1].q - w[0].q <= 600))
        {
            for band in bands.into_values() {
                run_group(band, range, duration, segs, frames)
            }
            return;
        }
    }
    let mut start = 0;
    let mut lo = range[0];
    for i in 4..points.len().saturating_sub(3) {
        let (a, b) = (points[i - 1], points[i]);
        if i - start >= 4
            && (a.r - a.q - (b.r - b.q)).abs() >= 350
            && b.q > a.q
            && stable(&points[i - 4..i])
            && stable(&points[i..i + 4])
        {
            run_group(points[start..i].to_vec(), [lo, b.q], duration, segs, frames);
            start = i;
            lo = b.q;
        }
    }
    run_group(
        points[start..].to_vec(),
        [lo, range[1]],
        duration,
        segs,
        frames,
    )
}
fn run_group(
    mut points: Vec<Point>,
    range: [i64; 2],
    duration: i64,
    segs: &mut Vec<V>,
    frames: &mut Vec<[i64; 2]>,
) {
    while points.len() >= 4 {
        let mut votes = BTreeMap::new();
        for p in &points {
            for k in 32..=48 {
                let offset = p.r * 40 - p.q * k;
                {
                    let b = (offset + 12000).div_euclid(24000);
                    *votes.entry((k, b)).or_insert(0usize) += 1
                }
            }
        }
        let Some(((k, b), _)) = votes
            .into_iter()
            .max_by_key(|((k, _), n)| (*n, -(k - 40i64).abs()))
        else {
            break;
        };
        let mut accepted = Vec::new();
        // A common offset quantized to two neighbouring archive timestamps
        // must not lose its endpoints to the boundaries of the vote bins.
        let locked = points.len() >= 8
            && points.iter().all(|p| p.cos >= -0.999)
            && points.iter().map(|p| p.r - p.q).max().unwrap()
                - points.iter().map(|p| p.r - p.q).min().unwrap()
                <= 540;
        points.retain(|p| {
            if locked || (p.r * 40 - p.q * k - b * 24000).abs() <= 19200 {
                accepted.push(*p);
                false
            } else {
                true
            }
        });
        if accepted.is_empty() {
            break;
        }
        let mut ptr = 0;
        while ptr < accepted.len() {
            let start = ptr;
            ptr += 1;
            while ptr < accepted.len() && accepted[ptr].q - accepted[ptr - 1].q <= 1250 {
                ptr += 1
            }
            let group = &accepted[start..ptr];
            if group.len() < 4 || group.iter().map(|p| p.r).collect::<BTreeSet<_>>().len() < 4 {
                continue;
            }
            let (mut s, mut off) = fit(group);
            // A 2 Hz reference rounds true offsets to neighbouring frames. A
            // two-bin distribution alone is not evidence of a change of speed.
            let mut offsets = group.iter().map(|p| p.r - p.q).collect::<Vec<_>>();
            offsets.sort_unstable();
            let span = offsets[offsets.len() - 1] - offsets[0];
            if group.len() >= 8 && span <= 540 && group.iter().all(|p| p.cos >= -0.999) {
                s = 1.;
                // One missing sample can force an otherwise exact match
                // onto a neighbouring frame. Trust a tight consensus of
                // strong direct anchors before averaging two offset bins.
                let median = offsets[offsets.len() / 2];
                let aligned = group
                    .iter()
                    .filter(|p| !p.crop && p.d <= 30 && (p.r - p.q - median).abs() <= 80)
                    .count();
                off = if span > 300 && aligned * 4 < group.len() * 3 {
                    (offsets[0] + offsets[offsets.len() - 1]) as f64 / 2.
                } else {
                    offsets[offsets.len() / 2] as f64
                };
            }
            if !(0.75..=1.33).contains(&s) {
                continue;
            }
            let mut dirs = [0; 8];
            for p in group {
                dirs[p.o] += 1
            }
            let orientation = (0..8).max_by_key(|&i| dirs[i]).unwrap();
            let lo = (if group[0].q - range[0] <= 520 {
                range[0]
            } else {
                group[0].q
            })
            .max((-off / s).round() as i64);
            let hi = (group.last().unwrap().q + 500)
                .min(range[1])
                .min(((duration as f64 - off) / s).round() as i64);
            if hi - lo < 1500 {
                continue;
            }
            let map = |t: i64| ((s * t as f64 + off).round() as i64).clamp(0, duration);
            let valid = group
                .iter()
                .filter(|p| p.q >= lo && p.q < hi && p.r >= map(lo) && p.r < map(hi))
                .collect::<Vec<_>>();
            if valid.len() < 2 {
                continue;
            }
            // A sequence-level vote alone is not a previewable frame pair.
            frames.extend(
                valid
                    .into_iter()
                    .filter(|p| p.geometric || p.d <= 43 || p.cos >= 0.80)
                    .map(|p| [p.q, p.r]),
            );
            segs.push(json!({"q":[lo,hi],"r":[map(lo),map(hi)],"scale":s,"orientation":orientation,"votes":group.len(),"crop":group.iter().filter(|p|p.crop).count()*2>group.len()}))
        }
    }
}
// A fitted trajectory is a hypothesis. Remove observed contradictions,
// including those between two clusters of strong temporal anchors.
fn disambiguate(segments: &mut Vec<V>) -> Vec<V> {
    // Rank competing mappings by actual anchor support on this and other
    // sampled intervals. The sign or magnitude of the offset has no prior.
    let interval = |s: &V| [s["q"][0].as_i64().unwrap(), s["q"][1].as_i64().unwrap()];
    let overlap = |x: &V, y: &V| {
        let [a, b] = interval(x);
        let [c, d] = interval(y);
        let r = |s: &V, i: usize| s["r"][i].as_i64().unwrap();
        (b.min(d) - a.max(c)).max(r(x, 1).min(r(y, 1)) - r(x, 0).max(r(y, 0)))
    };
    let at = |s: &V, t: i64| {
        s["r"][0].as_f64().unwrap() + (t - interval(s)[0]) as f64 * s["scale"].as_f64().unwrap()
    };
    let compatible = |x: &V, y: &V| {
        x["orientation"] == y["orientation"]
            && (at(x, interval(y)[0]) - at(y, interval(y)[0])).abs() <= 500.
            && (at(y, interval(x)[0]) - at(x, interval(x)[0])).abs() <= 500.
    };
    let weight = |x: &V| x["votes"].as_i64().unwrap();
    let scores = segments
        .iter()
        .map(|x| {
            weight(x) * 2
                + segments
                    .iter()
                    .filter(|y| overlap(x, y) <= 0 && compatible(x, y))
                    .map(weight)
                    .sum::<i64>()
        })
        .collect::<Vec<_>>();
    let mut ambiguous = Vec::new();
    let mut keep = Vec::new();
    for (i, x) in segments.iter().enumerate() {
        let mut competing = false;
        let mut tied = false;
        for (j, y) in segments.iter().enumerate() {
            let span = |z: &V| interval(z)[1] - interval(z)[0];
            if i == j
                || overlap(x, y) < 500
                || overlap(x, y) * 2 < span(x).min(span(y))
                || compatible(x, y)
            {
                continue;
            }
            if scores[j] > scores[i] {
                competing = true
            }
            if scores[j] == scores[i] {
                tied = true
            }
        }
        if !competing {
            if tied {
                ambiguous.push(x.clone())
            } else {
                keep.push(x.clone())
            }
        }
    }
    *segments = keep;
    ambiguous
}
// Check actual samples on both clocks. A low-quality observation or a
// missing interval cannot be vouched for by a neighbouring match. A still
// frame represents its whole measured run, not repeated independent votes.
type Footprint = ([usize; 28], [usize; 28], usize);
fn checked_segments(
    q: &Features,
    r: &Features,
    segments: Vec<V>,
    anchors: &[Point],
    footprint: Option<&Footprint>,
) -> Vec<V> {
    let mut result = Vec::new();
    for seg in segments {
        let lo = seg["q"][0].as_i64().unwrap();
        let hi = seg["q"][1].as_i64().unwrap();
        let base = seg["r"][0].as_i64().unwrap();
        let upper = seg["r"][1].as_i64().unwrap();
        if lo >= hi || base >= upper {
            continue;
        }
        // Use integer endpoints so rounding a cut never includes a blocked
        // millisecond on the other clock. Bounds are at most 24 hours.
        let (dq, dr) = (hi - lo, upper - base);
        let map = |t: i64| base + ((t - lo) * dr + dq / 2) / dq;
        let mut cuts = Vec::new();
        let mut block = |reverse: bool, a: i64, b: i64| {
            let (u, v) = if reverse {
                (
                    lo + (a - base) * dq / dr,
                    lo + ((b - base) * dq + dr - 1) / dr,
                )
            } else {
                (a, b)
            };
            if u < v {
                cuts.push((u, v))
            }
        };
        fn samples(f: &Features, begin: i64, end: i64) -> Vec<&Frame> {
            // Only multi-window input can arrive out of clock order.
            // Include the preceding sample in case it spans a long hold.
            let frames = if f.ranges.len() == 1 {
                let i = f.frames.partition_point(|x| x.t < begin).saturating_sub(1);
                let j = f.frames.partition_point(|x| x.t < end);
                &f.frames[i..j]
            } else {
                &f.frames[..]
            };
            let mut list = frames
                .iter()
                .filter(|x| x.t < end && x.end > begin)
                .collect::<Vec<_>>();
            if f.ranges.len() > 1 {
                list.sort_unstable_by_key(|x| x.t)
            }
            list
        }
        let left = samples(q, lo, hi);
        let right = samples(r, base, upper);
        for (xs, ys, start, stop, dest, reverse) in [
            (&left, &right, lo, hi, base, false),
            (&right, &left, base, upper, lo, true),
        ] {
            let (src_len, dst_len) = if reverse { (dr, dq) } else { (dq, dr) };
            let mut until = start;
            for (i, x) in xs.iter().enumerate() {
                let a = x.t.max(start);
                let b = x.end.min(xs.get(i + 1).map_or(stop, |y| y.t));
                // Do not synthesize a matching point in the delay. Only
                // suppress an apparent gap at a covered sampling boundary.
                let on_grid = i > 0
                    && xs[i - 1].quality >= 0.12
                    && x.quality >= 0.12
                    && x.t - x.grid_delay <= until;
                if a > until + 80 && !on_grid {
                    block(reverse, until, a)
                }
                until = until.max(b);
                if x.quality < 0.12 {
                    block(reverse, a, b);
                    continue;
                }
                // Compare each held sample with the matching part of the
                // other clock, including changes inside a long hold.
                for u in (a..b).step_by(500) {
                    let t = dest + ((u - start) * dst_len + src_len / 2) / src_len;
                    let idx = ys.partition_point(|y| y.end <= t - 350);
                    let mut observed = false;
                    let mut supported = false;
                    for y in ys[idx..].iter().take_while(|y| y.t <= t + 350) {
                        if y.quality < 0.12 || y.t.max(y.end - 500) < t - 350 {
                            continue;
                        }
                        observed = true;
                        let p = if reverse { pair(y, x) } else { pair(x, y) };
                        // A frame between two archived times may have
                        // direct spatial support from either neighbour
                        // even if neither selected it as its top vote.
                        if p.cos >= 0.50
                            || p.d < 78
                            || footprint.is_some_and(|(xs, ys, o)| {
                                let (a, b) = if reverse { (*y, *x) } else { (*x, *y) };
                                seg["orientation"] == *o
                                    && agreement(&rotate_signs(a, *o), b, xs, ys, 1) >= 0.52
                            })
                        {
                            supported = true;
                            break;
                        }
                    }
                    if observed
                        && !supported
                        && !anchors.iter().any(|p| {
                            let (a, b) = if reverse { (p.r, p.q) } else { (p.q, p.r) };
                            (a - u).abs() <= 260
                                && (b - t).abs() <= 350
                                && seg["orientation"] == p.o
                                && (p.geometric || p.d <= 43)
                        })
                    {
                        block(reverse, u, (u + 500).min(b))
                    }
                }
            }
            if stop > until + 80 {
                block(reverse, until, stop)
            }
        }
        // Fine PDQ observations are query-only. They can disprove support
        // inside a coarse cell but cannot fill missing primary observations.
        for f in &q.fine {
            if f.quality < 0.12 && lo <= f.t && f.t < hi {
                block(false, f.t, (f.t + 100).min(hi))
            }
        }
        if cuts.is_empty() {
            result.push(seg);
            continue;
        }
        if seg["joint"] == true {
            continue;
        }
        cuts.sort_unstable();
        let mut from = lo;
        for (to, next) in cuts.into_iter().chain([(hi, hi)]) {
            if to - from >= 1500 {
                let mut part = seg.clone();
                part["q"] = json!([from, to]);
                part["r"] = json!([map(from), map(to)]);
                if let (Some(a), Some(b)) = (seg["hold"][0].as_i64(), seg["hold"][1].as_i64()) {
                    let (a, b) = (a.max(from), b.min(to));
                    if a < b {
                        part["hold"] = json!([a, b])
                    } else {
                        part.as_object_mut().unwrap().remove("hold");
                    }
                }
                let votes = anchors
                    .iter()
                    .filter(|p| {
                        (from..to).contains(&p.q)
                            && (map(from)..map(to)).contains(&p.r)
                            && (map(p.q) - p.r).abs() <= 500
                    })
                    .map(|p| p.r)
                    .collect::<BTreeSet<_>>()
                    .len();
                if votes >= 2 {
                    part["votes"] = json!(votes.min(seg["votes"].as_u64().unwrap() as usize));
                    result.push(part)
                }
            }
            from = from.max(next)
        }
    }
    result
}
// Short disjoint samples have no individual run. Require a single, unique
// transform supported by independent visual anchors on the original clock.
fn joint_windows(
    q: &Features,
    r: &Features,
    points: &[Point],
    frames: &mut Vec<[i64; 2]>,
    ambiguous: &mut Vec<V>,
) -> Vec<V> {
    if q.ranges.len() < 3 || q.ranges.iter().any(|w| w[1] - w[0] >= 1500) {
        return vec![];
    }
    let mut anchors: Vec<_> = points.iter().copied().filter(|p| p.d <= 43).collect();
    anchors.sort_by_key(|p| p.d);
    anchors.truncate(96);
    let window = |p: &Point| q.ranges.iter().position(|w| w[0] <= p.q && p.q < w[1]);
    let mut candidates = BTreeMap::new();
    for a in &anchors {
        for b in &anchors {
            if b.q - a.q < 1500 || a.o != b.o {
                continue;
            }
            let slope = (b.r - a.r) as f64 / (b.q - a.q) as f64;
            if !(0.75..=1.33).contains(&slope) {
                continue;
            }
            let offset = a.r as f64 - slope * a.q as f64;
            let mut qs = BTreeSet::new();
            let mut rs = BTreeSet::new();
            let mut group = Vec::new();
            for p in &anchors {
                if p.o != a.o
                    || (p.r as f64 - p.q as f64 * slope - offset).abs() > 150.
                    || qs.contains(&p.q)
                    || rs.contains(&p.r)
                {
                    continue;
                }
                qs.insert(p.q);
                rs.insert(p.r);
                group.push(*p)
            }
            if group.len() < 4 {
                continue;
            }
            let windows = group.iter().filter_map(window).collect::<BTreeSet<_>>();
            if windows.len() < 3 {
                continue;
            }
            let (s, off) = fit(&group);
            if !(0.75..=1.33).contains(&s)
                || group
                    .iter()
                    .any(|p| (p.r as f64 - s * p.q as f64 - off).abs() > 160.)
            {
                continue;
            }
            let map = |t: i64| ((s * t as f64 + off).round() as i64).clamp(0, r.duration);
            let mut parts = Vec::new();
            let mut valid = Vec::new();
            let mut duration = 0;
            for i in windows {
                let w = q.ranges[i];
                let mut local = group
                    .iter()
                    .filter(|p| window(p) == Some(i))
                    .collect::<Vec<_>>();
                local.sort_by_key(|p| p.q);
                let lo = w[0].max(local[0].q - 500).max((-off / s).ceil() as i64);
                let hi = w[1]
                    .min(local.last().unwrap().q + 500)
                    .min(((r.duration as f64 - off) / s).floor() as i64);
                local.retain(|p| lo <= p.q && p.q < hi && map(lo) <= p.r && p.r < map(hi));
                if local.is_empty() || local.windows(2).any(|w| w[1].q - w[0].q > 750) {
                    continue;
                }
                let part = json!({"q":[lo,hi],"r":[map(lo),map(hi)],"scale":s,"orientation":a.o,
                    "votes":local.len(),"joint":true,"crop":local.iter().any(|p|p.crop)});
                if checked_segments(q, r, vec![part.clone()], &[], None).is_empty() {
                    continue;
                }
                duration += hi - lo;
                valid.extend(local.iter().map(|p| [p.q, p.r]));
                parts.push(part)
            }
            if duration < 1500 || parts.len() < 3 || valid.len() < 4 {
                continue;
            }
            valid.sort();
            candidates.insert(valid, (parts, s, off, a.o));
        }
    }
    let rank = |v: &(Vec<[i64; 2]>, (Vec<V>, f64, f64, usize))| (v.1.0.len(), v.0.len());
    let mut sorted = candidates.into_iter().collect::<Vec<_>>();
    sorted.sort_by_key(rank);
    let Some(best) = sorted.pop() else {
        return vec![];
    };
    let (_, s, off, dir) = &best.1;
    for other in sorted.iter().rev().take_while(|v| rank(v) == rank(&best)) {
        let (_, a, b, o) = &other.1;
        if dir != o
            || best
                .0
                .iter()
                .any(|[t, _]| ((s - a) * *t as f64 + off - b).abs() > 300.)
        {
            // Expose several equally supported alternatives without preferring
            // an offset. Cap evidence per hit for the native transport.
            for v in sorted.iter().filter(|v| rank(v) == rank(&best)).take(7) {
                ambiguous.extend(v.1.0.clone());
            }
            ambiguous.extend(best.1.0);
            return vec![];
        }
    }
    frames.extend(best.0);
    best.1.0
}
fn gaps(ranges: &[[i64; 2]], segs: &[V], side: &str) -> Vec<[i64; 2]> {
    let mut out = Vec::new();
    for &[mut t, end] in ranges {
        let mut cov = segs
            .iter()
            .map(|s| (s[side][0].as_i64().unwrap(), s[side][1].as_i64().unwrap()))
            .collect::<Vec<_>>();
        cov.sort();
        for (x, y) in cov {
            if y <= t || x >= end {
                continue;
            }
            if x > t {
                out.push([t, x])
            }
            t = y.max(t)
        }
        if t < end {
            out.push([t, end])
        }
    }
    out
}
// Detect a sustained visual hold independently of the audio route. An
// unchanged frame establishes the interval but cannot locate a subclip in it.
fn still_ranges(f: &Features, exemplar: &Frame) -> Vec<[i64; 2]> {
    let mut ranges: Vec<[i64; 2]> = Vec::new();
    for b in &f.frames {
        if b.quality < 0.12 {
            continue;
        }
        let p = pair(exemplar, b);
        if p.d > 20 || (p.d > 12 && p.cos < 0.88) {
            continue;
        }
        if let Some(last) = ranges.last_mut()
            && b.t <= last[1] + 60
            && f.ranges.iter().any(|w| last[0] >= w[0] && b.t < w[1])
        {
            last[1] = b.end
        } else {
            ranges.push([b.t, b.end])
        }
    }
    ranges.retain(|w| w[1] - w[0] >= 1500);
    ranges
}
// A hold contributes duration, never duplicate votes. Joining the dynamic
// runs requires matching both transitions and the intervening held frames.
fn bridge(
    q: &Features,
    r: &Features,
    segs: &mut Vec<V>,
    points: &[Point],
    footprint: Option<&Footprint>,
) {
    if segs.len() != 2 || q.ranges.len() != 1 {
        return;
    }
    let (a, b) = (&segs[0], &segs[1]);
    let start = a["q"][0].as_i64().unwrap();
    let left = a["q"][1].as_i64().unwrap();
    let right = b["q"][0].as_i64().unwrap();
    let end = b["q"][1].as_i64().unwrap();
    if right - left < 1000 || a["orientation"] != b["orientation"] {
        return;
    }
    let Some(exemplar) = q.frames.iter().find(|f| f.t < right && f.end > left) else {
        return;
    };
    let Some([u, v]) = still_ranges(q, exemplar)
        .into_iter()
        .find(|w| w[0] <= left + 250 && w[1] >= right - 250)
    else {
        return;
    };
    let anchors = points
        .iter()
        .filter(|p| p.q >= start && p.q < end && (p.q < u || p.q >= v))
        .copied()
        .collect::<Vec<_>>();
    if anchors.iter().filter(|p| p.q < u).count() < 3
        || anchors.iter().filter(|p| p.q >= v).count() < 3
    {
        return;
    }
    let (s, off) = fit(&anchors);
    if !(0.75..=1.33).contains(&s)
        || anchors
            .iter()
            .any(|p| (s * p.q as f64 + off - p.r as f64).abs() > 450.)
    {
        return;
    }
    let map = |t: i64| (s * t as f64 + off).round() as i64;
    if !still_ranges(r, exemplar)
        .iter()
        .any(|w| (map(u) - w[0]).abs() <= 550 && (map(v) - w[1]).abs() <= 550)
    {
        return;
    }
    let lo = start.max((-off / s).ceil() as i64);
    let mut hi = end.min(((r.duration as f64 - off) / s).floor() as i64);
    if let Some(tail) = q.frames.last()
        && tail.t == hi
        && tail.end - hi <= 500
        && map(tail.end) <= r.duration
        && r.frames.iter().any(|b| {
            if (b.t - map(hi)).abs() > 350 || b.quality < 0.12 {
                return false;
            }
            let p = pair(tail, b);
            p.d <= 43 || p.cos >= 0.80
        })
    {
        hi = tail.end;
    }
    if lo >= hi {
        return;
    }
    let merged = json!({"q":[lo,hi],"r":[map(lo),map(hi)],"hold":[u,v],"votes":anchors.len(),
        "orientation":a["orientation"],"scale":s,"crop":a["crop"]==true||b["crop"]==true});
    let checked = checked_segments(q, r, vec![merged], points, footprint);
    if checked.len() == 1 && checked[0]["q"] == json!([lo, hi]) {
        *segs = checked
    }
}
// A clip may start or end inside a hold. Use the visible transition as a
// clock only for a proper subclip with a unique matching hold. Check the
// complete dynamic side independently at that offset, without audio votes.
fn clipped_hold(q: &Features, r: &Features, segs: &mut [V]) {
    if q.ranges.len() != 1
        || q.duration + 500 >= r.duration
        || segs.len() != 1
        || segs[0]["crop"] == true
        || segs[0]["orientation"] != 0
        || segs[0]["hold"].is_array()
    {
        return;
    }
    let [start, end] = q.ranges[0];
    for prefix in [true, false] {
        let exemplar = if prefix {
            q.frames.first()
        } else {
            q.frames.last()
        }
        .unwrap();
        let holds = still_ranges(q, exemplar);
        let refs = still_ranges(r, exemplar);
        let ([[u, v]], [[a, b]]) = (holds.as_slice(), refs.as_slice()) else {
            continue;
        };
        let off = if prefix { b - v } else { a - u };
        if (if prefix {
            *u != start || *v + 1500 > end
        } else {
            *v != end || *u < start + 1500
        }) || u + off < *a
            || v + off > *b
            || start + off < 0
            || end + off > r.duration
            || (segs[0]["r"][0].as_i64().unwrap() - segs[0]["q"][0].as_i64().unwrap() - off).abs()
                > 350
        {
            continue;
        }
        let mut anchors = BTreeSet::new();
        let valid = q.frames.iter().filter(|f| f.t < *u || f.t >= *v).all(|f| {
            if f.quality < 0.12 {
                return false;
            }
            r.frames.iter().any(|g| {
                if g.quality < 0.12 || (g.t - f.t - off).abs() > 250 {
                    return false;
                }
                let p = pair(f, g);
                p.o == 0 && p.d <= 32 && p.cos >= 0.80 && anchors.insert(g.t)
            })
        });
        if valid && anchors.len() >= 3 {
            segs[0] = json!({"q":[start,end],"r":[start+off,end+off],"hold":[u,v],
               "scale":1.0,"orientation":0,"crop":false,"votes":anchors.len()});
            return;
        }
    }
}
// A transition is only observed on a sampling grid. Check a common
// clock against *both* transition intervals and independent moving
// landmarks. Never create a location from the held picture alone.
fn anchored_hold(
    q: &Features,
    r: &Features,
    segs: &mut Vec<V>,
    points: &[Point],
    frames: &mut Vec<[i64; 2]>,
    footprint: Option<&Footprint>,
) {
    if q.duration + 500 >= r.duration
        || q.ranges.len() != 1
        || segs.is_empty()
        || segs.len() > 2
        || segs.iter().any(|s| {
            s["hold"].is_array()
                || s["orientation"] != segs[0]["orientation"]
                || (s["scale"].as_f64().unwrap() - 1.).abs() > 0.01
        })
    {
        return;
    }
    let orientation = segs[0]["orientation"].as_u64().unwrap() as usize;
    let mut found = None;
    for p in points
        .iter()
        .filter(|p| p.o == orientation && (p.geometric || p.d <= 20))
    {
        let (Ok(i), Ok(j)) = (
            q.frames.binary_search_by_key(&p.q, |f| f.t),
            r.frames.binary_search_by_key(&p.r, |f| f.t),
        ) else {
            continue;
        };
        let (x, y) = (&q.frames[i], &r.frames[j]);
        if (x.end - x.t).max(y.end - y.t) < 1000 {
            continue;
        }
        let (qs, rs) = (still_ranges(q, x), still_ranges(r, y));
        let ([[u, v]], [[a, b]]) = (qs.as_slice(), rs.as_slice()) else {
            continue;
        };
        let (u, v, a, b) = (*u, *v, *a, *b);
        if !((u..v).contains(&p.q) && (a..b).contains(&p.r)) {
            continue;
        }
        let span = (u, v, a, b, p.geometric);
        if found.is_some_and(|prev| prev != span) {
            return;
        }
        found = Some(span)
    }
    let Some((u, v, a, b, geom)) = found else {
        return;
    };
    let prefix = u == 0;
    let suffix = v == q.duration;
    if prefix && suffix {
        return;
    }
    let mut shifts = Vec::new();
    let mut anchors = BTreeMap::new();
    for left in [true, false] {
        if left && prefix || !left && suffix {
            continue;
        }
        let (start, end, transition) = if left {
            (0, u, a - u)
        } else {
            (v, q.duration, b - v)
        };
        shifts.push(transition);
        let mut ticks = BTreeSet::new();
        let mut refs = BTreeSet::new();
        for p in points.iter().filter(|p| {
            p.o == orientation
                && p.geometric == geom
                && (p.geometric || p.d <= 43 || p.cos >= 0.80)
                && (start..end).contains(&p.q)
                && if left { p.r < a } else { p.r >= b }
        }) {
            if ticks.contains(&p.q) || refs.contains(&p.r) {
                continue;
            }
            ticks.insert(p.q);
            refs.insert(p.r);
            anchors.insert(p.q, p.r);
            shifts.push(p.r - p.q)
        }
        if ticks.len() < 3
            || ticks.first().unwrap() - start > 1550
            || end - ticks.last().unwrap() > 1550
            || ticks
                .iter()
                .zip(ticks.iter().skip(1))
                .any(|(x, y)| y - x > 1250)
        {
            return;
        }
    }
    let min = *shifts.iter().min().unwrap();
    let max = *shifts.iter().max().unwrap();
    if max - min > 600 {
        return;
    }
    let off = (max + min) / 2;
    if off < 0
        || off + q.duration > r.duration
        || u + off < a - 300
        || v + off > b + 300
        || segs
            .iter()
            .any(|s| (s["r"][0].as_i64().unwrap() - s["q"][0].as_i64().unwrap() - off).abs() > 300)
    {
        return;
    }
    let proposal = json!({"q":[0,q.duration],"r":[off,off+q.duration],"hold":[u,v],"votes":anchors.len(),"orientation":orientation,
    "scale":1.0,"crop":segs.iter().any(|s|s["crop"]==true)});
    let checked = checked_segments(q, r, vec![proposal], points, footprint);
    if checked.len() == 1 && checked[0]["q"] == json!([0, q.duration]) {
        *segs = checked;
        frames.extend(anchors.into_iter().map(|(x, y)| [x, y]));
    }
}
// When a hold is interrupted, only extend up to the first observed change.
// Require agreeing clocks on both sides and intersect the measured supports.
fn hold_edges(q: &Features, r: &Features, segs: &mut [V]) {
    if q.ranges.len() != 1 || segs.len() != 2 {
        return;
    }
    let left = segs[0]["q"][1].as_i64().unwrap();
    let right = segs[1]["q"][0].as_i64().unwrap();
    let offset = segs[0]["r"][1].as_i64().unwrap() - left;
    if right - left < 1000
        || (segs[1]["r"][0].as_i64().unwrap() - right - offset).abs() > 100
        || segs
            .iter()
            .any(|s| (s["scale"].as_f64().unwrap() - 1.).abs() > 0.01 || s["orientation"] != 0)
    {
        return;
    }
    let mut hi = left;
    let mut lo = right;
    for t in [left, right - 1] {
        let Some(f) = q.frames.iter().find(|a| a.t <= t && a.end > t) else {
            continue;
        };
        let other = still_ranges(r, f);
        for [a, b] in still_ranges(q, f) {
            for &[c, d] in &other {
                let (u, v) = (a.max(c - offset), b.min(d - offset));
                if u <= left && v > left {
                    hi = hi.max(v)
                }
                if v >= right && u < right {
                    lo = lo.min(u)
                }
            }
        }
    }
    if hi < lo {
        segs[0]["q"][1] = json!(hi);
        segs[0]["r"][1] = json!(hi + offset);
        segs[1]["q"][0] = json!(lo);
        segs[1]["r"][0] = json!(lo + offset)
    }
}
// Rectangular crop registration from quantized derivative signs. Use several
// SSCD proposals to estimate one footprint, then vote independently in time.
fn rotate_signs(a: &Frame, o: usize) -> [u8; 784] {
    let mut g = [0; 784];
    let rev = |x: u8| (x >> 1) | ((x & 1) << 1);
    for (i, &v) in a.gradients.iter().enumerate() {
        let (mut x, mut y) = (i % 28, i / 28);
        let (mut dx, mut dy) = (v & 3, v >> 2);
        if o >= 4 {
            x = 27 - x;
            dx = rev(dx)
        }
        for _ in 0..o % 4 {
            (x, y) = (27 - y, x);
            (dx, dy) = (rev(dy), dx)
        }
        g[y * 28 + x] = dx | (dy << 2)
    }
    g
}
fn agreement(a: &[u8], b: &Frame, xs: &[usize; 28], ys: &[usize; 28], step: usize) -> f32 {
    let (mut correct, mut count) = (0, 0);
    for y in (1..27).step_by(step) {
        for x in (1..27).step_by(step) {
            let p = a[y * 28 + x];
            let t = b.gradients[ys[y] * 28 + xs[x]];
            correct += (p & t).count_ones() as i32;
            count += (((p | (p >> 1)) & (t | (t >> 1))) & 5).count_ones() as i32;
        }
    }
    if count < 120 / (step * step) as i32 {
        0.
    } else {
        (2 * correct - count) as f32 / count as f32
    }
}
// A screenshot can fall between reference samples. Check local structure
// against the nearest frames, allowing a small amount of camera motion.
fn screen(a: &Frame, b: &Frame) -> f32 {
    let grid = std::array::from_fn(|i| i);
    let direct = agreement(&a.gradients, b, &grid, &grid, 1);
    let shifted = motion(&a.gradients, b, &grid, &grid);
    if direct >= 0.25 && shifted >= 0.48 {
        0.5 * (direct + shifted)
    } else {
        direct
    }
}
fn motion(a: &[u8], b: &Frame, xs: &[usize; 28], ys: &[usize; 28]) -> f32 {
    let mut best = 0f32;
    for dx in -2..=2 {
        let x = std::array::from_fn(|i| (xs[i] as i32 + dx).clamp(0, 27) as usize);
        for dy in -2..=2 {
            let y = std::array::from_fn(|i| (ys[i] as i32 + dy).clamp(0, 27) as usize);
            best = best.max(agreement(a, b, &x, &y, 1))
        }
    }
    best
}
fn spatial(
    q: &Features,
    r: &Features,
    g: &Guard,
    grid: &mut Option<Footprint>,
) -> Result<Vec<Point>> {
    if q.frames.len() < 4 || r.frames.len() < 4 {
        return Ok(vec![]);
    }
    let mut clocks = BTreeMap::new();
    let mut seeds = Vec::new();
    for a in q
        .frames
        .iter()
        .filter(|a| a.quality >= 0.12)
        .step_by((q.frames.len() / 20).max(1))
        .take(20)
    {
        g.check()?;
        let best = r
            .frames
            .iter()
            .filter(|b| b.quality >= 0.12)
            .map(|b| {
                let cos = dot(&a.vec, &b.vec) as f32 / (a.norm * b.norm).max(1.);
                *clocks
                    .entry((b.t - a.t + 50).div_euclid(100))
                    .or_insert(0f32) += (cos - 0.50).max(0.);
                (cos, b)
            })
            .max_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((cos, b)) = best
            && cos >= 0.60
        {
            seeds.push((cos, a, b))
        }
    }
    if seeds.len() < 4 {
        return Ok(vec![]);
    }
    let centre = clocks
        .into_iter()
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .unwrap()
        .0
        * 100;
    // Seek a footprint across the clip, never from a single busy scene.
    let mut nearby = BTreeMap::new();
    for a in q
        .frames
        .iter()
        .filter(|a| a.quality >= 0.12)
        .step_by((q.frames.len() / 36).max(1))
        .take(36)
    {
        let index = r.frames.partition_point(|b| b.t < a.t + centre - 540);
        if let Some((s, b)) = r.frames[index..]
            .iter()
            .take_while(|f| f.t <= a.t + centre + 540)
            .filter(|f| f.quality >= 0.12)
            .map(|f| (dot(&a.vec, &f.vec) as f32 / (a.norm * f.norm).max(1.), f))
            .max_by(|x, y| x.0.total_cmp(&y.0))
            && s >= 0.50
        {
            let bin = a.t * 6 / q.duration.max(1);
            let row = nearby.entry(bin).or_insert((s, a, b));
            if s > row.0 {
                *row = (s, a, b)
            }
        }
    }
    if nearby.len() >= 5 {
        seeds = nearby.into_values().collect()
    }
    seeds.sort_by(|a, b| b.0.total_cmp(&a.0));
    seeds.truncate(6);
    let index = |offset: usize, w: usize| {
        std::array::from_fn::<_, 28, _>(|i| offset + ((2 * i + 1) * w) / 56)
    };
    let mut best = 0.;
    let mut rect = None;
    for o in 0..8 {
        let rotated = seeds
            .iter()
            .map(|(_, a, b)| (rotate_signs(a, o), *b))
            .collect::<Vec<_>>();
        for w in (14..=28usize).step_by(2) {
            g.check()?;
            for h in (14..=28usize).step_by(2) {
                for x in 0..=28 - w {
                    let xs = index(x, w);
                    for y in 0..=28 - h {
                        let ys = index(y, h);
                        let mut scores = [0.; 6];
                        for (i, (a, b)) in rotated.iter().enumerate() {
                            scores[i] = agreement(a, b, &xs, &ys, 3)
                        }
                        scores.sort_unstable_by(|a, b| b.total_cmp(a));
                        let s = (scores[0] + scores[1] + scores[2]) / 3.;
                        if s > best {
                            best = s;
                            rect = Some((xs, ys, o))
                        }
                    }
                }
            }
        }
        if best >= 0.72 {
            break;
        }
    }
    let Some((mut xs, mut ys, o)) = rect.filter(|_| best >= 0.32) else {
        return Ok(vec![]);
    };
    let rotated = seeds
        .iter()
        .map(|(_, a, b)| (rotate_signs(a, o), *b))
        .collect::<Vec<_>>();
    // Refine each edge in half-cell units; the reference grid rarely
    // coincides with both edges of the original crop.
    let refine = |orig: [usize; 28], fixed: &[usize; 28], horizontal: bool| {
        let mut adjusted = orig;
        let mut peak = f32::NEG_INFINITY;
        for l in (orig[0] * 2).saturating_sub(3)..=orig[0] * 2 + 3 {
            for end in (orig[27] * 2).saturating_sub(1)..=(orig[27] * 2 + 5).min(56) {
                let cells = std::array::from_fn(|i| (l * 56 + (2 * i + 1) * (end - l)) / 112);
                let (x, y) = if horizontal {
                    (&cells, fixed)
                } else {
                    (fixed, &cells)
                };
                let mut scores = [0.; 6];
                for (i, (a, b)) in rotated.iter().enumerate() {
                    scores[i] = agreement(a, b, x, y, 1)
                }
                scores.sort_by(|a, b| b.total_cmp(a));
                let score = scores[0] + scores[1] + scores[2];
                if score > peak {
                    peak = score;
                    adjusted = cells
                }
            }
        }
        adjusted
    };
    xs = refine(xs, &ys, true);
    ys = refine(ys, &xs, false);
    xs = refine(xs, &ys, true);
    let mapped = q
        .frames
        .iter()
        .chain(&q.fine)
        .filter(|a| a.quality >= 0.12)
        .map(|a| (a, rotate_signs(a, o)))
        .collect::<Vec<_>>();
    *grid = Some((xs, ys, o));
    let crop = xs[0] > 0 || xs[27] < 27 || ys[0] > 0 || ys[27] < 27;
    // First establish a shared clock from independent spatial peaks. Weak
    // samples can only support it inside that footprint and offset band.
    if q.frames.len() >= 8 {
        let mut peaks = Vec::new();
        for (a, signs) in mapped.iter().filter(|(a, _)| !a.vec.is_empty()) {
            g.check()?;
            if let Some((s, b)) = r
                .frames
                .iter()
                .filter(|b| b.quality >= 0.12)
                .filter(|b| agreement(signs, b, &xs, &ys, 3) >= 0.21)
                .map(|b| (agreement(signs, b, &xs, &ys, 1), b))
                .max_by(|a, b| a.0.total_cmp(&b.0))
                && s >= 0.32
            {
                peaks.push((s, b.t - a.t));
            }
        }
        let mut hist = BTreeMap::new();
        for &(s, t) in &peaks {
            for delta in [0, 500] {
                let e = hist
                    .entry((t - delta + 50).div_euclid(100))
                    .or_insert((0, 0));
                e.0 += 1;
                if s >= 0.50 {
                    e.1 += 1
                }
            }
        }
        if let Some((&bin, &(votes, strong))) = hist.iter().max_by_key(|(_, v)| **v)
            && votes >= 8
            && strong >= 4
            && votes * 4 >= peaks.len() * 3
        {
            let lo = bin * 100;
            let band = peaks
                .iter()
                .filter(|(_, t)| *t >= lo - 80 && *t <= lo + 580)
                .map(|(_, t)| *t)
                .collect::<Vec<_>>();
            let off = (band.iter().min().unwrap() + band.iter().max().unwrap()) / 2;
            let mut aligned = Vec::new();
            for (a, signs) in mapped.iter().filter(|(a, _)| !a.vec.is_empty()) {
                let i = r.frames.partition_point(|b| b.t < a.t + off - 310);
                if let Some((s, b)) = r.frames[i..]
                    .iter()
                    .take_while(|b| b.t <= a.t + off + 310)
                    .filter(|b| b.quality >= 0.12)
                    .map(|b| {
                        let v = agreement(signs, b, &xs, &ys, 1);
                        (
                            if v < 0.30 && motion(signs, b, &xs, &ys) >= 0.42 {
                                0.30
                            } else {
                                v
                            },
                            b,
                        )
                    })
                    .max_by(|a, b| a.0.total_cmp(&b.0))
                    && s >= 0.30
                {
                    aligned.push(Point {
                        o,
                        crop,
                        geometric: true,
                        ..pair(a, b)
                    })
                }
            }
            if aligned.len() * 5 >= q.frames.len() * 4
                && aligned.len() >= 8
                && aligned.iter().map(|p| p.r).collect::<BTreeSet<_>>().len() >= 6
            {
                return Ok(aligned);
            }
        }
    }
    // A marginal coarse proposal needs the independent multi-frame proof
    // above. Do not let it reach the fallback four-anchor fit.
    if best < 0.40 {
        return Ok(vec![]);
    }
    let mut points = Vec::new();
    for b in &r.frames {
        if b.quality < 0.12 {
            continue;
        }
        g.check()?;
        let mut peak = None;
        for (a, signs) in &mapped {
            let coarse = agreement(signs, b, &xs, &ys, 3);
            if coarse < 0.47 {
                continue;
            }
            let cost = agreement(signs, b, &xs, &ys, 1);
            if cost >= 0.52 && peak.is_none_or(|(s, _): (f32, Point)| cost > s) {
                let mut p = pair(a, b);
                p.crop = crop;
                p.geometric = true;
                p.o = o;
                peak = Some((cost, p))
            }
        }
        if let Some((_, p)) = peak {
            points.push(p)
        }
    }
    points.sort_by_key(|p| p.q);
    points.dedup_by_key(|p| p.q);
    Ok(points)
}
// Full visual identity requires one near-unshifted clock, checked against
// actual observations in both directions. Never stretch a clip to fit a
// reference or count a held frame as repeated independent support.
fn whole(q: &Features, r: &Features, seg: &V) -> bool {
    let rate = seg["scale"].as_f64().unwrap();
    let o = seg["orientation"].as_u64().unwrap() as usize;
    if q.duration.min(r.duration) < 4800
        || (q.duration - r.duration).abs() > 80
        || (rate - 1.).abs() > 0.01
        || seg["crop"] == true
    {
        return false;
    }
    for (side, f) in [("q", q), ("r", r)] {
        if seg[side][0].as_i64().unwrap() > 80
            || (f.duration - seg[side][1].as_i64().unwrap()).abs() > 80
            || f.frames.first().is_none_or(|x| x.t > 80)
            || f.frames.last().is_none_or(|x| f.duration - x.end > 80)
            || f.frames.windows(2).any(|v| v[1].t - v[0].end > 80)
        {
            return false;
        }
    }
    let supported = |a: &Features, b: &Features, reverse: bool| {
        let mut distinct = BTreeSet::new();
        for x in &a.frames {
            if x.quality < 0.12 {
                return false;
            }
            let from = b.frames.partition_point(|f| f.end <= x.t - 80);
            let mut until = x.t;
            for y in b.frames[from..].iter().take_while(|f| f.t < x.end) {
                if y.t > until + 80 || y.quality < 0.12 {
                    continue;
                }
                let p = if reverse { pair(y, x) } else { pair(x, y) };
                if p.o != o || p.crop || !(p.d <= 43 || (p.d <= 60 && p.cos >= 0.91)) {
                    continue;
                }
                until = until.max(y.end);
                distinct.insert(x.hashes[0]);
                if until >= x.end - 80 {
                    break;
                }
            }
            if until == x.t || until < x.end - 80 {
                return false;
            }
        }
        distinct.len() >= 4
    };
    supported(q, r, false) && supported(r, q, true)
}

// Side channel for display only. Never feeds the RC8 decision or ranking.
// One query here is one playback interval. Keep one compatible clock per content.
fn hint(points: &[Point]) -> V {
    let mut best = (0usize, 0i64, V::Null);
    let mut seen = BTreeSet::new();
    let pts = points
        .iter()
        .filter(|p| p.d <= 43 && seen.insert((p.q, p.r)))
        .take(64)
        .collect::<Vec<_>>();
    for a in &pts {
        for b in &pts {
            if b.q - a.q < 450 || a.o != b.o {
                continue;
            }
            let rate = (b.r - a.r) as f64 / (b.q - a.q) as f64;
            if !(0.75..=1.33).contains(&rate) {
                continue;
            }
            let off = a.r as f64 - rate * a.q as f64;
            let mut q = BTreeSet::new();
            let mut r = BTreeSet::new();
            for p in &pts {
                if p.o == a.o
                    && !q.contains(&p.q)
                    && !r.contains(&p.r)
                    && (p.r as f64 - rate * p.q as f64 - off).abs() <= 160.
                {
                    q.insert(p.q);
                    r.insert(p.r);
                }
            }
            if q.len() < 2 {
                continue;
            }
            let (lo, hi) = (*q.first().unwrap(), *q.last().unwrap());
            if (q.len(), hi - lo) > (best.0, best.1) {
                best = (
                    q.len(),
                    hi - lo,
                    json!({"direction":a.o,"rate":rate,"offset":off.round() as i64,"support":q.len(),"span":[lo,hi]}),
                )
            }
        }
    }
    best.2
}
#[test]
fn hints_deduplicate_and_keep_direction() {
    let p = |q, r, o| Point {
        q,
        r,
        o,
        d: 18,
        cos: 0.9,
        crop: false,
        geometric: false,
        score: 1.,
    };
    assert!(hint(&[p(0, 5, 0), p(0, 5, 0), p(600, 5, 0), p(600, 605, 1)]).is_null());
    let v = hint(&[
        p(0, 5000, 2),
        p(500, 5550, 2),
        p(1000, 6100, 2),
        p(1000, 6100, 2),
    ]);
    assert_eq!(v["support"], 3);
    assert_eq!(v["rate"], 1.1);
    assert_eq!(v["offset"], 5000);
}
pub fn compare(
    q: &Features,
    r: &Features,
    bytes: bool,
    jpeg: bool,
    sampled: bool,
    g: &Guard,
) -> Result<V> {
    if !sampled && !q.image && !r.image && q.duration > r.duration && r.duration > 0 {
        let mut v = compare(r, q, bytes, jpeg, false, g)?;
        invert(&mut v);
        return Ok(v);
    }
    let mut evidence = V::Null;
    let mut audio = Vec::new();
    for a in &q.sounds {
        for b in &r.sounds {
            g.check()?;
            if let Some(v) = sound(a, b, bytes) {
                audio.push(v)
            }
        }
    }
    let heard = audio.iter().any(|v| v["accepted"] == true);
    let comparable = q.visual() && r.visual();
    let mut segs = Vec::new();
    let mut ambiguous = Vec::new();
    let mut frames = Vec::new();
    let mut d = None;
    let mut cos = None;
    let mut score = 0f32;
    let mut inliers = 0;
    let mut still = V::Null;
    let mut relation = if heard && comparable {
        "audio_only"
    } else {
        "unknown"
    };
    let mut same = false;
    if comparable {
        let mut best = None;
        let mut points = Vec::new();
        let mut refined = BTreeMap::new();
        let mut screenshots = Vec::new();
        let mut sequence = Vec::new();
        let mut runners = Vec::new();
        for a in q.frames.iter().chain(&q.fine) {
            g.check()?;
            if a.quality < 0.12 {
                continue;
            }
            let range_index = q
                .ranges
                .iter()
                .position(|x| x[0] <= a.t && a.t < x[1])
                .unwrap_or(0);
            let mut peak = None;
            let mut background = Vec::new();
            let mut low = None;
            for b in if bytes {
                std::slice::from_ref(a)
            } else {
                r.frames.as_slice()
            } {
                if b.quality < 0.12 {
                    continue;
                }
                if bytes && a.t != b.t {
                    continue;
                }
                let p = pair(a, b);
                if q.image != r.image && (p.d <= 43 || p.cos >= 0.55) {
                    let v = if q.image { screen(a, b) } else { screen(b, a) };
                    screenshots.push((p, v));
                }
                if q.fine.is_empty() && !bytes && !q.image && !r.image {
                    // The first eight rows and columns of the DCT vary more slowly.
                    // Test the whole sequence against other offsets in this reference.
                    let (cost, dir) = a
                        .hashes
                        .iter()
                        .enumerate()
                        .map(|(i, h)| {
                            let cost = (0..8)
                                .map(|k| (h[31 - 2 * k] ^ b.hashes[0][31 - 2 * k]).count_ones())
                                .sum::<u32>();
                            (cost, i)
                        })
                        .min()
                        .unwrap();
                    background.push(cost);
                    if cost <= 22 {
                        runners.push((
                            cost,
                            Point {
                                o: dir,
                                crop: false,
                                ..p
                            },
                        ))
                    }
                    if low.is_none_or(|(c, _): (u32, Point)| cost < c) {
                        low = Some((
                            cost,
                            Point {
                                o: dir,
                                crop: false,
                                ..p
                            },
                        ))
                    }
                }
                d = Some(d.unwrap_or(256u32).min(p.d));
                cos = Some(cos.unwrap_or(-1f32).max(p.cos));
                if p.d <= 43
                    && refined
                        .get(&(range_index, p.r))
                        .is_none_or(|old: &Point| old.d > p.d)
                {
                    refined.insert((range_index, p.r), p);
                }
                if peak.is_none_or(|x: Point| x.score < p.score) {
                    peak = Some(p)
                }
            }
            if let Some((cost, p)) = low
                && background.len() >= 8
            {
                let mid = background.len() / 2;
                let median = *background.select_nth_unstable(mid).1;
                if cost * 5 <= median * 3 {
                    sequence.push(p)
                }
            }
            if let Some(p) = peak {
                if best.is_none_or(|x: Point| x.score < p.score) {
                    best = Some(p)
                }
                if !a.vec.is_empty() && (p.d <= 43 || p.cos >= 0.80) {
                    points.push(p)
                }
            }
        }
        if sequence.len() >= 8 {
            let mut dirs = [0; 8];
            for p in &sequence {
                dirs[p.o] += 1
            }
            let dir = (0..8).max_by_key(|&i| dirs[i]).unwrap();
            sequence.retain(|p| p.o == dir);
            if sequence.len() >= 8
                && sequence.len() > points.len()
                && sequence.iter().map(|p| p.r).collect::<BTreeSet<_>>().len() >= 6
            {
                let (s, off) = fit(&sequence);
                // A weak neighbour needs independent support in both time and direction.
                if (0.75..=1.33).contains(&s) {
                    let mut bests = BTreeMap::<i64, (f64, Point)>::new();
                    for (cost, p) in runners {
                        let residual = (p.r as f64 - s * p.q as f64 - off).abs();
                        if p.o != dir || residual > 440. {
                            continue;
                        }
                        let rank = cost as f64 + residual / 100.;
                        if bests.get(&p.q).is_none_or(|(prev, _)| rank < *prev) {
                            bests.insert(p.q, (rank, p));
                        }
                    }
                    if bests.len() >= sequence.len() {
                        sequence = bests.into_values().map(|v| v.1).collect()
                    }
                }
                points = sequence;
            }
        }
        if q.frames.len() >= 4
            && refined.len() >= 4
            && (!q.fine.is_empty() || refined.len() >= points.len())
        {
            points = refined.into_values().collect();
            points.sort_by_key(|p| p.q);
        }
        if sampled && !q.image && !r.image {
            evidence = hint(&points);
        }
        if let Some(mut p) = best {
            score = p.score;
            if q.image != r.image {
                let time = |p: &Point| if q.image { p.r } else { p.q };
                let proposal =
                    |p: &Point| json!({"q":[p.q,p.q],"r":[p.r,p.r],"scale":1.0,"orientation":p.o});
                screenshots.retain(|(x, v)| {
                    x.d <= 24
                        || (x.d <= 43 && x.cos >= 0.86)
                        || x.cos >= 0.96
                        || (*v >= 0.42 && x.cos >= 0.60)
                });
                screenshots.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.d.cmp(&b.0.d)));
                if let Some(&(top, strong)) = screenshots.first() {
                    let (image, video) = if q.image { (q, r) } else { (r, q) };
                    let spans = still_ranges(video, &image.frames[0]);
                    if !spans.is_empty() {
                        still = if q.image {
                            json!({"q":[[0,0]],"r":spans,"alignment":"undetermined"})
                        } else {
                            json!({"q":spans,"r":[[0,0]],"alignment":"undetermined"})
                        };
                        relation = "partial";
                    } else if let Some(other) = screenshots.iter().find(|(x, v)| {
                        (time(x) - time(&top)).abs() >= 750
                            && (*v >= strong - 0.06 || x.d <= top.d + 10 && x.d <= 32)
                    }) {
                        ambiguous = vec![proposal(&top), proposal(&other.0)];
                    } else {
                        relation = "screenshot";
                        frames.push([top.q, top.r]);
                        segs.push(proposal(&top));
                    }
                }
            } else if q.image {
                if q.image && r.image && p.d > 12 {
                    inliers = geom(&q.frames[0], &r.frames[0], false);
                    let mut mirrored = q.frames[0].clone();
                    mirrored.orb = std::mem::take(&mut mirrored.mirror);
                    let n = geom(&mirrored, &r.frames[0], true);
                    if n > inliers {
                        p.o = 4;
                        inliers = n
                    }
                }
                let conflict = q.image
                    && r.image
                    && !p.crop
                    && inliers == 0
                    && local_conflict(&q.frames[0], &r.frames[0], p.o);
                if bytes
                    || jpeg
                    || (!conflict && p.d <= 12)
                    || (p.crop && p.d <= 24)
                    || (!conflict && p.cos > 0.97 && p.d <= 24)
                    || inliers >= 10
                {
                    relation = if sampled || p.crop || p.d > 12 {
                        "partial"
                    } else {
                        same = true;
                        "full"
                    };
                    segs.push(json!({"q":[p.q,p.q],"r":[p.r,p.r],"scale":1.0,"orientation":p.o}));
                    frames.push([p.q, p.r]);
                }
            } else if bytes && !sampled {
                segs.push(
                    json!({"q":[0,q.duration],"r":[0,r.duration],"scale":1.0,"orientation":0}),
                );
                frames.extend(
                    q.frames
                        .iter()
                        .filter(|p| p.quality >= 0.12)
                        .map(|p| [p.t, p.t]),
                );
            } else {
                let mut footprint = None;
                if q.ranges.len() == 1
                    && p.d > 43
                    && points.iter().filter(|x| x.d <= 43).count() * 4 < q.frames.len() * 3
                    && p.cos >= 0.60
                {
                    let mut grid = None;
                    let extra = spatial(q, r, g, &mut grid)?;
                    if extra.len() >= 4
                        && (extra.len() > points.len() || extra.len() * 2 >= q.frames.len())
                    {
                        footprint = grid;
                        points = extra
                    }
                }
                for range in &q.ranges {
                    runs(
                        points
                            .iter()
                            .filter(|p| p.q >= range[0] && p.q < range[1])
                            .copied()
                            .collect(),
                        *range,
                        r.duration,
                        &mut segs,
                        &mut frames,
                    );
                }
                if segs.len() > 1 {
                    ambiguous = disambiguate(&mut segs)
                }
                segs.sort_by_key(|s| s["q"][0].as_i64());
                for i in 1..segs.len() {
                    let cut = segs[i]["q"][0].as_i64().unwrap();
                    let prev = &mut segs[i - 1];
                    let end = prev["q"][1].as_i64().unwrap();
                    if end > cut {
                        prev["q"][1] = json!(cut);
                        prev["r"][1] = json!(
                            prev["r"][1].as_i64().unwrap()
                                - ((end - cut) as f64 * prev["scale"].as_f64().unwrap()).round()
                                    as i64
                        );
                    }
                }
                segs.retain(|s| s["q"][1].as_i64() > s["q"][0].as_i64());
                bridge(q, r, &mut segs, &points, footprint.as_ref());
                if !sampled {
                    clipped_hold(q, r, &mut segs);
                    if ambiguous.is_empty() {
                        anchored_hold(q, r, &mut segs, &points, &mut frames, footprint.as_ref())
                    }
                }
                hold_edges(q, r, &mut segs);
                // No extension or join may erase an observed hole.
                segs = checked_segments(q, r, segs, &points, footprint.as_ref());
                if sampled && segs.is_empty() && ambiguous.is_empty() {
                    segs = joint_windows(q, r, &points, &mut frames, &mut ambiguous);
                }
                if segs.is_empty() && !q.ranges.is_empty() && q.frames.len() < 4 * q.ranges.len() {
                    let exemplar = &q.frames[0];
                    let qs = still_ranges(q, exemplar);
                    let rs = still_ranges(r, exemplar);
                    if qs.len() == q.ranges.len()
                        && qs.iter().zip(&q.ranges).all(|(a, b)| {
                            a[0] >= b[0] && a[1] <= b[1] && a[1] - a[0] >= b[1] - b[0] - 150
                        })
                        && !rs.is_empty()
                    {
                        still = json!({"q":qs,"r":rs,"alignment":"undetermined"});
                        relation = "partial";
                    }
                }
                if !segs.is_empty() {
                    let covered = |f: &Features, k: &str| {
                        gaps(&f.ranges, &segs, k)
                            .iter()
                            .map(|g| g[1] - g[0])
                            .sum::<i64>()
                            <= 250
                    };
                    let a = covered(q, "q");
                    let b = covered(r, "r");
                    relation = if sampled {
                        "partial"
                    } else if a
                        && b
                        && segs.len() == 1
                        && ambiguous.is_empty()
                        && whole(q, r, &segs[0])
                        && segs[0]["votes"].as_i64().unwrap() * 500
                            + segs[0]["hold"][1].as_i64().unwrap_or(0)
                            - segs[0]["hold"][0].as_i64().unwrap_or(0)
                            >= q.duration * 8 / 10
                    {
                        same = true;
                        "full"
                    } else if a && !b {
                        "contained"
                    } else if b && !a {
                        "contains"
                    } else {
                        "partial"
                    };
                }
            }
        }
        if !sampled && (bytes || jpeg) {
            relation = if bytes { "bytes" } else { "jpeg" };
            same = true;
            score = 1.
        }
    }
    if relation == "full"
        && q.image
        && r.image
        && !bytes
        && !jpeg
        && d.is_some_and(|x| x > 12)
        && cos.unwrap_or(0.) < 0.97
    {
        same = false;
        relation = "partial";
    }
    if !ambiguous.is_empty() {
        relation = "unknown";
        same = false;
        segs.clear();
        frames.clear()
    }
    if still.is_object() {
        same = false;
        segs.clear();
        frames.clear()
    }
    let accepted = !matches!(relation, "unknown" | "audio_only") && !still.is_object();
    if !accepted {
        score *= 0.49
    }
    if !comparable {
        score = audio
            .iter()
            .filter_map(|v| v["score"].as_f64())
            .fold(0., f64::max) as f32
    }
    if !q.image && !r.image {
        frames.retain(|f| {
            segs.iter().any(|s| {
                s["q"][0].as_i64().unwrap() <= f[0]
                    && f[0] < s["q"][1].as_i64().unwrap()
                    && s["r"][0].as_i64().unwrap() <= f[1]
                    && f[1] < s["r"][1].as_i64().unwrap()
                    && (s["r"][0].as_f64().unwrap()
                        + (f[0] - s["q"][0].as_i64().unwrap()) as f64
                            * s["scale"].as_f64().unwrap()
                        - f[1] as f64)
                        .abs()
                        <= 500.
            })
        })
    }
    frames.sort();
    frames.dedup();
    let n = frames.len();
    if n > 3 {
        frames = vec![frames[n / 4], frames[n / 2], frames[n * 3 / 4]]
    }
    let gaps_q = gaps(&q.ranges, &segs, "q");
    let gaps_r = gaps(&r.ranges, &segs, "r");
    Ok(
        json!({"identity":if same{"same"}else{"unknown"},"relation":relation,"bytes":bytes,"jpeg_reconstruction":jpeg,"sampled":sampled,"accepted":accepted,
 "hint":evidence,"segments":segs,"still":still,"ambiguous":ambiguous,"frames":frames,"audio":audio,"pdq":d,"sscd":cos,"inliers":inliers,"score":score,
 "routes":{"audio":if q.sounds.is_empty()||r.sounds.is_empty(){"unavailable"}else if heard{"match"}else{"no_match"},"pdq":if d.is_some(){"searched"}else{"unavailable"},"sscd":if cos.is_some(){"searched"}else{"unavailable"}},
 "coverage_q":q.ranges,"coverage_r":r.ranges,"gaps":gaps_q,"gaps_r":gaps_r}),
    )
}
pub fn invert(v: &mut V) {
    if v["still"].is_object() {
        let t = v["still"]["q"].take();
        v["still"]["q"] = v["still"]["r"].take();
        v["still"]["r"] = t;
    }
    for (x, y) in [("coverage_q", "coverage_r"), ("gaps", "gaps_r")] {
        let t = v[x].take();
        v[x] = v[y].take();
        v[y] = t;
    }
    for k in ["audio", "segments", "ambiguous"] {
        for seg in v[k].as_array_mut().unwrap() {
            if seg["hold"].is_array() {
                let map = |i: usize| {
                    seg["r"][0].as_i64().unwrap()
                        + ((seg["hold"][i].as_i64().unwrap() - seg["q"][0].as_i64().unwrap())
                            as f64
                            * seg["scale"].as_f64().unwrap())
                        .round() as i64
                };
                seg["hold"] = json!([map(0), map(1)]);
            }
            let t = seg["q"].take();
            seg["q"] = seg["r"].take();
            seg["r"] = t;
            seg["scale"] = json!(1. / seg["scale"].as_f64().unwrap());
            if let Some(i) = seg["orientation"].as_u64() {
                seg["orientation"] = json!(if i < 4 { (4 - i) % 4 } else { i })
            }
        }
    }
    for pair in v["frames"].as_array_mut().unwrap() {
        pair.as_array_mut().unwrap().swap(0, 1)
    }
    if v["relation"] == "contained" {
        v["relation"] = json!("contains")
    } else if v["relation"] == "contains" {
        v["relation"] = json!("contained")
    }
}

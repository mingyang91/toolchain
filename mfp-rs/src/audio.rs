use audiofp::{Fingerprinter, Panako, SampleRate, Wang, matching::*};

pub struct Library {
    refs: Vec<(Option<WangRefIndex>, Option<PanakoRefIndex>)>,
    wang: WangMatcher,
    panako: PanakoMatcher,
}
pub struct Search {
    pub counts: (usize, usize),
    pub best: Option<(usize, &'static str, MatchResult)>,
    pub second: u32,
    pub accepted: bool,
}
fn extract(samples: &[f32]) -> (audiofp::WangFingerprint, audiofp::PanakoFingerprint) {
    let rate = SampleRate::HZ_8000;
    (
        Wang::new(Default::default())
            .extract(samples, rate)
            .unwrap(),
        Panako::new(Default::default())
            .extract(samples, rate)
            .unwrap(),
    )
}
impl Library {
    pub fn build(rows: &[Vec<f32>]) -> Self {
        let w = WangMatchConfig {
            min_score: 0.,
            min_votes: 1,
            min_prominence: 0.,
            ..Default::default()
        };
        let p = PanakoMatchConfig {
            min_score: 0.,
            min_votes: 1,
            min_prominence: 0.,
            ..Default::default()
        };
        let refs = rows
            .iter()
            .map(|row| {
                let (a, b) = extract(row);
                (WangRefIndex::build(&a, &w), PanakoRefIndex::build(&b, &p))
            })
            .collect();
        Self {
            refs,
            wang: WangMatcher::new(w),
            panako: PanakoMatcher::new(p),
        }
    }
    pub fn query(&self, samples: &[f32]) -> Search {
        let (a, b) = extract(samples);
        let mut hits = Vec::new();
        for (i, (w, p)) in self.refs.iter().enumerate() {
            let x = w
                .as_ref()
                .map(|r| self.wang.match_one_prebuilt(&a, r))
                .unwrap_or(MatchResult::NONE);
            let y = p
                .as_ref()
                .map(|r| self.panako.match_one_prebuilt(&b, r))
                .unwrap_or(MatchResult::NONE);
            let (kind, r) = if y.votes > x.votes {
                ("P", y)
            } else {
                ("W", x)
            };
            if r.votes > 0 {
                hits.push((i, kind, r));
            }
        }
        hits.sort_by_key(|h| std::cmp::Reverse(h.2.votes));
        let second = hits.get(1).map_or(0, |h| h.2.votes);
        let best = hits.first().copied();
        let accepted = best
            .is_some_and(|(_, _, m)| m.votes >= 8 && m.prominence >= 1. && m.votes >= 2 * second);
        Search {
            counts: (a.hashes.len(), b.hashes.len()),
            best,
            second,
            accepted,
        }
    }
}

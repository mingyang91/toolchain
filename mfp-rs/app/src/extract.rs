use super::*;
use audiofp::{Fingerprinter, Panako, SampleRate, Wang};
use candle_core::Device;
use feasibility::image::{Network, normalized, quantize};
use image::{DynamicImage, RgbImage, imageops};
use purevision_core::{Gray8, Image};
use purevision_features::{OrbParams, detect_and_compute_orb};
use rayon::prelude::*;
pub const MODEL: &str = "9f26bd4c848cc19b73d2ae92eea6e04886f61a7b764ceb7a13aeee62e6a6db56";
pub const SCHEMA: &str = "pdq1-sscd9f26-i8-224-audiofp047-v8-local-rows-checked-bands-pts";
fn metal_available() -> bool {
    #[cfg(not(feature = "metal"))]
    {
        false
    }
    #[cfg(feature = "metal")]
    {
        #[link(name = "Metal", kind = "framework")]
        unsafe extern "C" {
            fn MTLCopyAllDevices() -> *const std::ffi::c_void;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        unsafe extern "C" {
            fn CFArrayGetCount(array: *const std::ffi::c_void) -> isize;
            fn CFRelease(value: *const std::ffi::c_void);
        }
        unsafe {
            let devices = MTLCopyAllDevices();
            if devices.is_null() {
                return false;
            }
            let count = CFArrayGetCount(devices);
            CFRelease(devices);
            count > 0
        }
    }
}
pub fn device_status(cfg: &V) -> V {
    let ok = cfg["backend"] != "metal" || metal_available();
    json!({"requested":cfg["backend"],"available":ok,
    "backend":if ok{cfg["backend"].clone()}else{V::Null},
    "error":(!ok).then_some("metal_unavailable")})
}
pub struct Model {
    net: Network,
    device: Device,
    pub last: Instant,
}
impl Model {
    pub fn allocated(&self) -> usize {
        #[cfg(feature = "metal")]
        if let Device::Metal(m) = &self.device {
            return m.device().current_allocated_size();
        }
        0
    }
    fn load(cfg: &V) -> Result<Self> {
        let bytes = fs::read(field(cfg, "model")?).context("weights")?;
        ensure!(sha(&bytes) == MODEL, "weights");
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes))?;
        let device = if cfg["backend"] == "metal" {
            ensure!(metal_available(), "metal_unavailable");
            std::panic::catch_unwind(|| Device::new_metal(0))
                .ok()
                .context("metal_unavailable")?
                .context("metal_unavailable")?
        } else {
            Device::Cpu
        };
        // Only the exact digest above uses this storage layout. No pickle execution.
        let mut tensors = Vec::new();
        for i in 0..320 {
            let mut b = Vec::new();
            archive
                .by_name(&format!("sscd_disc_mixup.torhcscript/data/{i}"))?
                .read_to_end(&mut b)?;
            tensors.push(
                b.chunks_exact(4)
                    .map(|x| f32::from_le_bytes(x.try_into().unwrap()))
                    .collect::<Vec<f32>>(),
            )
        }
        let net = Network::load(&device, |i| tensors[i].clone())?;
        Ok(Self {
            net,
            device,
            last: Instant::now(),
        })
    }
}
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Frame {
    pub t: i64,
    pub grid_delay: i64,
    pub end: i64,
    pub hashes: Vec<[u8; 32]>,
    pub crops: Vec<[u8; 32]>,
    pub gradients: Vec<u8>,
    pub edges: Vec<u8>,
    pub mirror: Vec<(f32, f32, [u64; 4])>,
    pub quality: f32,
    pub vec: Vec<i8>,
    pub scale: f32,
    pub norm: f32,
    pub orb: Vec<(f32, f32, [u64; 4])>,
}
#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Sound {
    pub start: i64,
    pub end: i64,
    pub wang: Vec<(u32, u32)>,
    pub panako: Vec<(u32, u32, u32, u32)>,
}
#[derive(Serialize, Deserialize, Default, Clone)]
pub struct Features {
    pub frames: Vec<Frame>,
    #[serde(skip)]
    pub fine: Vec<Frame>,
    pub sounds: Vec<Sound>,
    pub ranges: Vec<[i64; 2]>,
    pub jpeg: String,
    pub duration: i64,
    pub image: bool,
    pub sketch: Vec<u64>,
}
impl Features {
    // Three 12-bit projections of local keypoints, separately for the
    // ordinary and mirrored orientations. Only for shortlisting, never a
    // match by itself. A crop can have both a poor PDQ and low global SSCD.
    fn sketch_image(&mut self) {
        if !self.image || self.frames.len() != 1 {
            return;
        }
        let f = &self.frames[0];
        self.sketch = vec![0; 384];
        for (part, descriptors) in self.sketch.chunks_exact_mut(192).zip([&f.orb, &f.mirror]) {
            for (_, _, d) in descriptors {
                for i in 0..3 {
                    let code = d[i] as usize & 4095;
                    part[64 * i + code / 64] |= 1u64 << (code % 64);
                }
            }
        }
    }
    pub fn visual(&self) -> bool {
        self.frames.iter().any(|x| x.quality >= 0.12)
    }
    pub fn shift(&mut self, by: i64) {
        for f in self.frames.iter_mut().chain(&mut self.fine) {
            f.t += by;
            f.end += by
        }
        for s in &mut self.sounds {
            s.start += by;
            s.end += by
        }
        for v in &mut self.ranges {
            v[0] += by;
            v[1] += by
        }
    }
    pub fn merge(&mut self, mut p: Self) {
        self.frames.append(&mut p.frames);
        self.fine.append(&mut p.fine);
        self.sounds.append(&mut p.sounds);
        self.ranges.append(&mut p.ranges);
        self.duration = self.duration.max(p.duration);
        self.image |= p.image;
    }
}
fn describe(im: RgbImage, t: i64, still: bool) -> Result<(Frame, Vec<u8>)> {
    let square = imageops::resize(&im, 224, 224, imageops::FilterType::Triangle);
    let gray = DynamicImage::ImageRgb8(square.clone())
        .to_luma8()
        .into_raw();
    let mut f = Frame {
        t,
        end: t + 500,
        ..Default::default()
    };
    // Two thresholded derivative signs per cell. No luminance samples are retained.
    let mut values = [0i32; 784];
    for (i, &l) in gray.iter().enumerate() {
        values[(i / 224 / 8) * 28 + i % 224 / 8] += l as i32
    }
    let sign = |x: i32| {
        if x > 320 {
            1
        } else if x < -320 {
            2
        } else {
            0
        }
    };
    for y in 0..28usize {
        for x in 0..28usize {
            let dy = values[(y + 1).min(27) * 28 + x] - values[y.saturating_sub(1) * 28 + x];
            let dx = values[y * 28 + (x + 1).min(27)] - values[y * 28 + x.saturating_sub(1)];
            f.gradients.push(sign(dx) | (sign(dy) << 2));
        }
    }
    let base = RgbImage::from_fn(224, 224, |x, y| {
        image::Rgb([gray[(224 * y + x) as usize]; 3])
    });
    for i in 0..8 {
        let rotated = input::orient(&base, i);
        let old =
            pdqhash::image::GrayImage::from_raw(224, 224, rotated.pixels().map(|p| p[0]).collect())
                .unwrap();
        let (hash, q) =
            pdqhash::generate_pdq_full_size(&pdqhash::image::DynamicImage::ImageLuma8(old));
        if i == 0 {
            f.quality = q
        }
        f.hashes.push(hash)
    }
    for edge in [156, 180, 202] {
        let region =
            imageops::crop_imm(&base, (224 - edge) / 2, (224 - edge) / 2, edge, edge).to_image();
        let crop = imageops::resize(&region, 224, 224, imageops::FilterType::Triangle);
        let old =
            pdqhash::image::GrayImage::from_raw(224, 224, crop.pixels().map(|p| p[0]).collect())
                .unwrap();
        f.crops
            .push(pdqhash::generate_pdq_full_size(&pdqhash::image::DynamicImage::ImageLuma8(old)).0)
    }
    if still {
        // Sparse signs and chroma classes only, never retain RGB or luma.
        let mut cells = [[0i32; 3]; 56 * 56];
        for (i, c) in square.pixels().enumerate() {
            let cell = &mut cells[i / 224 / 4 * 56 + i % 224 / 4];
            for j in 0..3 {
                cell[j] += c[j] as i32
            }
        }
        let light = |i: usize| cells[i][0] + 2 * cells[i][1] + cells[i][2];
        let strong = |v: i32| {
            if v > 16 * 64 {
                1u8
            } else if v < -16 * 64 {
                2
            } else {
                0
            }
        };
        for i in 0..56 * 56 {
            let [r, g, b] = cells[i];
            let x = if i % 56 == 0 || i % 56 == 55 {
                0
            } else {
                strong(light(i + 1) - light(i - 1))
            };
            let y = if !(56..56 * 55).contains(&i) {
                0
            } else {
                strong(light(i + 56) - light(i - 56))
            };
            let color = |c: i32| {
                if c > 55 * 16 {
                    2u8
                } else if c.abs() < 20 * 16 {
                    1
                } else {
                    0
                }
            };
            f.edges
                .push(x | y << 2 | color(r - g) << 4 | color(b - g) << 6);
        }
        let scaled = imageops::resize(&im, 384, 384, imageops::FilterType::Triangle);
        for inv in [false, true] {
            let lum = DynamicImage::ImageRgb8(if inv {
                imageops::flip_horizontal(&scaled)
            } else {
                scaled.clone()
            })
            .to_luma8()
            .into_raw();
            let g = Image::<Gray8>::from_vec(384, 384, lum)?;
            let (points, ds) = detect_and_compute_orb(
                g.as_view(),
                OrbParams {
                    fast_threshold: 9,
                    max_features: 800,
                    ..Default::default()
                },
            )?;
            let rows = points
                .iter()
                .zip(ds)
                .map(|(p, d)| (p.pt.x, p.pt.y, d.words))
                .collect();
            if inv { f.mirror = rows } else { f.orb = rows }
        }
    }
    Ok((f, square.into_raw()))
}
pub struct Inference {
    pub cfg: V,
    pub model: Mutex<Option<Model>>,
}
impl Inference {
    fn flush(
        &self,
        guard: &Guard,
        batch: &mut Vec<(Frame, Vec<u8>)>,
        out: &mut Features,
    ) -> Result<()> {
        if batch.is_empty() {
            return Ok(());
        }
        guard.check()?;
        let mut lock = self.model.lock().unwrap();
        if lock.is_none() {
            *lock = Some(Model::load(&self.cfg)?)
        }
        let m = lock.as_mut().unwrap();
        let bytes = batch
            .iter()
            .flat_map(|r| r.1.iter().copied())
            .collect::<Vec<_>>();
        let input = normalized(&bytes, &m.device)?;
        let rows = m.net.forward(&input, |_, _| {})?.to_vec2::<f32>()?;
        m.last = Instant::now();
        drop(lock);
        for ((mut f, _), row) in batch.drain(..).zip(rows) {
            ensure!(
                row.len() == 512 && row.iter().all(|x| x.is_finite()),
                "inference"
            );
            f.scale = row.iter().map(|x| x.abs()).fold(0., f32::max) / 127.;
            f.vec = quantize(&row);
            f.norm = (f.vec.iter().map(|x| i32::from(*x).pow(2)).sum::<i32>() as f32).sqrt();
            out.frames.push(f)
        }
        Ok(())
    }
    pub fn run(
        &self,
        src: &mut dyn input::Source,
        mut opt: input::Options,
        g: &Guard,
        seed: Vec<Frame>,
        mut save: impl FnMut(&[Frame]) -> Result<()> + Send,
    ) -> Result<(Features, V)> {
        let mut out = Features {
            frames: seed,
            ..Default::default()
        };
        let mut batch = Vec::new();
        let mut checkpoint = out.frames.len();
        let through = out.frames.last().map(|f| f.t);
        let mut last = None;
        let begin = Instant::now();
        let mut describe_time = Duration::ZERO;
        let mut network_time = Duration::ZERO;
        let mut accept = |row: (Frame, Vec<u8>), primary: bool| -> Result<()> {
            g.check()?;
            let t = row.0.t;
            if !primary {
                out.fine.push(row.0);
                return Ok(());
            }
            // Equal pictures separated by an actual PTS gap are two
            // observations. Do not manufacture an uninterrupted hold.
            let usable = row.0.quality >= 0.12;
            let consecutive = last.is_some_and(|(h, prev, quality)| {
                h == row.0.hashes[0] && usable == quality && t - prev <= 580
            });
            last = Some((row.0.hashes[0], t, usable));
            if consecutive {
                if let Some((f, _)) = batch.last_mut() {
                    let f: &mut Frame = f;
                    f.end = t + 500
                } else if let Some(f) = out.frames.last_mut() {
                    f.end = t + 500
                }
                return Ok(());
            }
            batch.push(row);
            if batch.len() == 8 {
                let before = Instant::now();
                self.flush(g, &mut batch, &mut out)?;
                network_time += before.elapsed();
                if out.frames.len() >= checkpoint + 32 {
                    save(&out.frames[checkpoint..])?;
                    checkpoint = out.frames.len()
                }
            }
            Ok(())
        };
        // Bound RGB staging per request and share the same workers across
        // concurrent clients. Indexed collect preserves decoder order.
        static POOL: std::sync::OnceLock<Option<rayon::ThreadPool>> = std::sync::OnceLock::new();
        // A bounded, ordered pipeline. One additional chunk (16 selected
        // frames) may queue while inference consumes the previous chunk.
        // Only the consumer touches deduplication and checkpoint state.
        let mut waiting = Duration::ZERO;
        let res = std::thread::scope(|scope| {
            type Chunk = Vec<Result<((Frame, Vec<u8>), bool)>>;
            let (send, receive) = std::sync::mpsc::sync_channel::<Chunk>(1);
            let task = std::thread::Builder::new().spawn_scoped(scope, move || -> Result<()> {
                for chunk in receive {
                    for value in chunk {
                        let (row, primary) = value?;
                        accept(row, primary)?;
                    }
                }
                Ok(())
            })?;
            let mut pending = Vec::new();
            let mut drain = |rows: Vec<(i64, RgbImage, bool, bool)>| -> Result<()> {
                let before = Instant::now();
                let work = |(t, im, primary, still)| -> Result<_> {
                    g.check()?;
                    Ok((describe(im, t, still)?, primary))
                };
                let items: Vec<_> = if rows.len() > 1
                    && let Some(pool) = POOL
                        .get_or_init(|| rayon::ThreadPoolBuilder::new().num_threads(4).build().ok())
                {
                    pool.install(|| rows.into_par_iter().map(work).collect())
                } else {
                    rows.into_iter().map(work).collect()
                };
                describe_time += before.elapsed();
                let queued = Instant::now();
                send.send(items).map_err(|_| anyhow::anyhow!("inference"))?;
                waiting += queued.elapsed();
                Ok(())
            };
            let res = input::decode(src, opt, g, |t, im, primary, still| {
                g.check()?;
                if through.is_some_and(|last| t <= last) {
                    return Ok(());
                }
                pending.push((t, im, primary, still));
                if pending.len() == 16 {
                    drain(std::mem::take(&mut pending))?
                }
                Ok(())
            })
            .and_then(|m| {
                drain(pending)?;
                Ok(m)
            });
            drop(send);
            let t = Instant::now();
            task.join().map_err(|_| anyhow::anyhow!("inference"))??;
            waiting += t.elapsed();
            res
        });
        let mut m = match res {
            Ok(m) => m,
            Err(e)
                if opt.vt
                    && g.check().is_ok()
                    && !matches!(
                        e.to_string().as_str(),
                        "weights" | "metal" | "metal_unavailable" | "inference"
                    ) =>
            {
                opt.vt = false;
                let (features, mut meta) = self.run(src, opt, g, out.frames, save)?;
                meta["fallback"] = json!("software_retry");
                return Ok((features, meta));
            }
            Err(e) => return Err(e),
        };
        let before = Instant::now();
        self.flush(g, &mut batch, &mut out)?;
        let tail = before.elapsed();
        network_time += tail;
        let video_time = begin.elapsed();
        out.duration = m.duration;
        out.jpeg = m.jpeg;
        out.image = m.duration == 0 && !out.frames.is_empty();
        out.sketch_image();
        // Recovered checkpoints went through this same decode. Annotate
        // only primary observations that survived deduplication.
        for (t, delay) in m.delays {
            if let Ok(i) = out.frames.binary_search_by_key(&t, |f| f.t) {
                out.frames[i].grid_delay = delay;
            }
        }
        let mut range = opt.range.unwrap_or([0, m.duration]);
        ensure!(range[1] <= m.duration + 250, "range");
        range[1] = range[1].min(m.duration);
        if let Some(f) = out.frames.last_mut() {
            f.end = f.end.min(range[1])
        }
        if !out.image {
            for f in &mut out.frames {
                f.orb.clear();
                f.mirror.clear()
            }
        }
        if !out.frames.is_empty() {
            out.ranges.push(range)
        }
        if opt.range.is_some() && opt.audio {
            m.meta["audio_samples"] = json!(m.audio.len());
        }
        if m.audio.len() > 2048 {
            let rate = SampleRate::HZ_8000;
            let w = Wang::new(Default::default()).extract(&m.audio, rate);
            let p = Panako::new(Default::default()).extract(&m.audio, rate);
            if let (Ok(w), Ok(p)) = (w, p) {
                let s = Sound {
                    start: m.audio_start,
                    end: m.audio_start + m.audio.len() as i64 / 8,
                    wang: w.hashes.into_iter().map(|x| (x.hash, x.t_anchor)).collect(),
                    panako: p
                        .hashes
                        .into_iter()
                        .map(|x| (x.hash, x.t_anchor, x.t_b, x.t_c))
                        .collect(),
                };
                if !s.wang.is_empty() || !s.panako.is_empty() {
                    out.sounds.push(s)
                }
            }
        }
        m.meta["fingerprint"] = json!(SCHEMA);
        if opt.refine {
            m.meta["timing_us"] = json!({
                "decode":(video_time - describe_time - waiting - tail).as_micros(),
                "overlap":network_time.saturating_sub(waiting+tail).as_micros(),
                "describe":describe_time.as_micros(), "inference":network_time.as_micros(),
                "audio":(begin.elapsed()-video_time).as_micros()
            });
        }
        m.meta["samples"] = json!(out.frames.len());
        if !out.frames.is_empty() {
            m.meta["backend"] = self.cfg["backend"].clone()
        }
        Ok((out, m.meta))
    }
}

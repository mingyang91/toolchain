//! AVIO exclusively owns its buffer. Decoders never resolve URLs.
use super::*;
use ffmpeg_next::{self as ff, codec, ffi::*, format, frame, media::Type};
use image::{DynamicImage, RgbImage, imageops};
use std::{
    ffi::{c_char, c_void},
    io::{Seek, SeekFrom},
    ptr::{null, null_mut},
};
pub trait Source: Read + Seek {}
impl<T: Read + Seek> Source for T {}
struct Io<'a> {
    src: &'a mut dyn Source,
    size: i64,
}
unsafe extern "C" fn read(p: *mut c_void, b: *mut u8, n: i32) -> i32 {
    if n <= 0 {
        return AVERROR_EOF;
    }
    unsafe {
        match (*p.cast::<Io>())
            .src
            .read(std::slice::from_raw_parts_mut(b, n as usize))
        {
            Ok(0) => AVERROR_EOF,
            Ok(m) => m as i32,
            Err(_) => -libc::EIO,
        }
    }
}
unsafe extern "C" fn seek(p: *mut c_void, n: i64, w: i32) -> i64 {
    let io = unsafe { &mut *p.cast::<Io>() };
    let pos = match w & !AVSEEK_FORCE {
        AVSEEK_SIZE => return io.size,
        0 if n >= 0 => SeekFrom::Start(n as u64),
        1 => SeekFrom::Current(n),
        2 => SeekFrom::End(n),
        _ => return -1,
    };
    io.src.seek(pos).map_or(-1, |x| x as i64)
}
unsafe extern "C" fn deny(
    _: *mut AVFormatContext,
    _: *mut *mut AVIOContext,
    _: *const c_char,
    _: i32,
    _: *mut *mut AVDictionary,
) -> i32 {
    -libc::EPERM
}
struct Buffer(*mut AVIOContext);
impl Drop for Buffer {
    fn drop(&mut self) {
        unsafe {
            av_free((*self.0).buffer.cast());
            avio_context_free(&mut self.0)
        }
    }
}
fn open(io: &mut Io) -> Result<(format::context::Input, Buffer)> {
    unsafe {
        let b = av_malloc(65536).cast::<u8>();
        ensure!(!b.is_null(), "memory");
        let pb = avio_alloc_context(
            b,
            65536,
            0,
            (io as *mut Io).cast(),
            Some(read),
            None,
            Some(seek),
        );
        if pb.is_null() {
            av_free(b.cast());
            bail!("memory")
        }
        let guard = Buffer(pb);
        let mut ctx = avformat_alloc_context();
        ensure!(!ctx.is_null(), "memory");
        (*ctx).pb = pb;
        (*ctx).flags |= AVFMT_FLAG_CUSTOM_IO;
        (*ctx).io_open = Some(deny);
        (*ctx).format_whitelist=av_strdup(c"mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,mpeg,avi,wav,mp3,aac,flac,ogg,aiff,flv,asf,h264,hevc".as_ptr());
        (*ctx).protocol_whitelist = av_strdup(c"none".as_ptr());
        (*ctx).max_streams = 32;
        ensure!(
            avformat_open_input(&mut ctx, null(), null(), null_mut()) >= 0,
            "decode"
        );
        let input = format::context::Input::wrap(ctx);
        ensure!(avformat_find_stream_info(ctx, null_mut()) >= 0, "decode");
        Ok((input, guard))
    }
}
unsafe extern "C" fn choose(ctx: *mut AVCodecContext, f: *const AVPixelFormat) -> AVPixelFormat {
    unsafe {
        let mut cur = f;
        while *cur != AVPixelFormat::AV_PIX_FMT_NONE {
            if *cur == AVPixelFormat::AV_PIX_FMT_VIDEOTOOLBOX {
                return *cur;
            }
            cur = cur.add(1);
        }
        avcodec_default_get_format(ctx, f)
    }
}
#[link(name = "VideoToolbox", kind = "framework")]
unsafe extern "C" {
    static kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder: Ref;
    fn VTSessionCopyProperty(session: Ref, key: Ref, allocator: Ref, out: *mut Ref) -> i32;
}
fn hardware(v: &codec::decoder::Video) -> Option<bool> {
    // AVVideotoolboxContext starts with its VTDecompressionSessionRef.
    // Some device-backed decoders keep the context private.
    unsafe {
        let ctx = (*v.as_ptr()).hwaccel_context;
        if ctx.is_null() {
            return None;
        }
        let session = *(ctx.cast::<Ref>());
        let mut value = null();
        if session.is_null()
            || VTSessionCopyProperty(
                session,
                kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
                null(),
                &mut value,
            ) != 0
            || value.is_null()
        {
            return None;
        }
        let enabled = value == kCFBooleanTrue;
        CFRelease(value);
        Some(enabled)
    }
}
fn context(s: &format::stream::Stream, vt: bool) -> Result<codec::Context> {
    let mut c = codec::Context::from_parameters(s.parameters())?;
    unsafe {
        let raw = c.as_mut_ptr();
        (*raw).thread_count = 3;
        (*raw).max_pixels = 8192 * 8192;
        if vt
            && (*raw).width >= 1280
            && matches!(c.id(), codec::Id::H264 | codec::Id::HEVC)
            && av_hwdevice_ctx_create(
                &mut (*raw).hw_device_ctx,
                AVHWDeviceType::AV_HWDEVICE_TYPE_VIDEOTOOLBOX,
                null(),
                null_mut(),
                0,
            ) >= 0
        {
            (*raw).get_format = Some(choose);
        }
    }
    Ok(c)
}
fn angle(s: &format::stream::Stream) -> i32 {
    unsafe {
        let p = (*s.as_ptr()).codecpar;
        let d = av_packet_side_data_get(
            (*p).coded_side_data,
            (*p).nb_coded_side_data,
            AVPacketSideDataType::AV_PKT_DATA_DISPLAYMATRIX,
        );
        if d.is_null() || (*d).size < 36 {
            return 0;
        }
        ((-av_display_rotation_get((*d).data.cast()) / 90.).round() as i32).rem_euclid(4)
    }
}
pub fn orient(im: &RgbImage, r: i32) -> RgbImage {
    let a = if r >= 4 {
        imageops::flip_horizontal(im)
    } else {
        im.clone()
    };
    match r % 4 {
        1 => imageops::rotate90(&a),
        2 => imageops::rotate180(&a),
        3 => imageops::rotate270(&a),
        _ => a,
    }
}
fn pixels(v: &frame::Video, rotation: i32) -> Result<RgbImage> {
    let mut cpu = frame::Video::empty();
    let v = if v.format() == format::Pixel::VIDEOTOOLBOX {
        unsafe {
            ensure!(
                av_hwframe_transfer_data(cpu.as_mut_ptr(), v.as_ptr(), 0) >= 0,
                "transfer"
            )
        };
        &cpu
    } else {
        v
    };
    let ratio = f64::from(v.aspect_ratio());
    let w = v.width() as f64
        * if (0.1..10.).contains(&ratio) {
            ratio
        } else {
            1.
        };
    let h = v.height() as f64;
    let factor = (512. / w.max(h)).min(1.);
    let (w, h) = ((factor * w).round() as u32, (factor * h).round() as u32);
    ensure!(w > 0 && h > 0, "dimensions");
    let mut rgb = frame::Video::empty();
    ff::software::scaling::Context::get(
        v.format(),
        v.width(),
        v.height(),
        format::Pixel::RGB24,
        w,
        h,
        ff::software::scaling::Flags::BILINEAR,
    )?
    .run(v, &mut rgb)?;
    let data = rgb
        .data(0)
        .chunks(rgb.stride(0))
        .take(h as usize)
        .flat_map(|row| row[..w as usize * 3].iter().copied())
        .collect();
    Ok(orient(
        &RgbImage::from_raw(w, h, data).context("rgb")?,
        rotation,
    ))
}
#[derive(Default)]
pub struct Media {
    pub delays: Vec<(i64, i64)>,
    pub meta: V,
    pub audio: Vec<f32>,
    pub audio_start: i64,
    pub duration: i64,
    pub jpeg: String,
}
#[derive(Clone, Copy)]
pub struct Options {
    pub video: bool,
    pub audio: bool,
    pub vt: bool,
    pub refine: bool,
    pub preview: Option<i64>,
    pub range: Option<[i64; 2]>,
}
// Decode JBRD with libjxl. Require a completed output stream, never just a flag.
#[link(name = "jxl")]
unsafe extern "C" {
    fn JxlDecoderCreate(manager: Ref) -> Ref;
    fn JxlDecoderDestroy(d: Ref);
    fn JxlDecoderSubscribeEvents(d: Ref, e: i32) -> i32;
    fn JxlDecoderSetInput(d: Ref, p: *const u8, n: usize) -> i32;
    fn JxlDecoderCloseInput(d: Ref);
    fn JxlDecoderProcessInput(d: Ref) -> i32;
    fn JxlDecoderSetJPEGBuffer(d: Ref, p: *mut u8, n: usize) -> i32;
    fn JxlDecoderReleaseJPEGBuffer(d: Ref) -> usize;
}
struct Decoder(Ref);
impl Drop for Decoder {
    fn drop(&mut self) {
        unsafe { JxlDecoderDestroy(self.0) }
    }
}
fn reconstruct(data: &[u8]) -> Option<Vec<u8>> {
    // Some entropy streams need contiguous output. Grow even if stalled,
    // keeping only one buffer and bounding the reconstructed size.
    const LIMIT: usize = 256 * 1024 * 1024;
    let mut chunk = vec![0u8; data.len().clamp(262144, 4 * 1024 * 1024)];
    let mut filled = 0;
    unsafe {
        let d = JxlDecoderCreate(null());
        if d.is_null() {
            return None;
        }
        let _decoder = Decoder(d);
        if JxlDecoderSubscribeEvents(d, 0x3000) != 0
            || JxlDecoderSetInput(d, data.as_ptr(), data.len()) != 0
        {
            return None;
        }
        JxlDecoderCloseInput(d);
        let mut set = false;
        for _ in 0..1024 {
            let status = JxlDecoderProcessInput(d);
            if set && matches!(status, 0 | 6) {
                let n = chunk.len().checked_sub(JxlDecoderReleaseJPEGBuffer(d))?;
                if n < filled {
                    return None;
                }
                if status == 0 {
                    chunk.truncate(n);
                    return chunk.starts_with(&[255, 216]).then_some(chunk);
                }
                if chunk.len() == LIMIT {
                    return None;
                }
                filled = n;
                chunk.resize((2 * chunk.len()).min(LIMIT), 0);
            }
            match status {
                0x2000 | 6 => {
                    let remaining = &mut chunk[filled..];
                    if JxlDecoderSetJPEGBuffer(d, remaining.as_mut_ptr(), remaining.len()) != 0 {
                        return None;
                    }
                    set = true
                }
                0x1000 => {}
                _ => return None,
            }
        }
        None
    }
}
fn picture(data: &[u8], kind: &str, out: &mut Media) -> Result<RgbImage> {
    if kind == "heic" {
        return heic(data, out);
    }
    let image = if kind == "jxl" {
        if let Some(jpeg) = reconstruct(data) {
            out.jpeg = sha(&jpeg);
            let rgb = picture(&jpeg, "jpeg", out)?;
            out.meta["codec"] = json!("jxl");
            return Ok(rgb);
        }
        let j = jxl_oxide::JxlImage::builder()
            .read(data)
            .map_err(anyhow::Error::from_boxed)?;
        ensure!(
            j.width() as u64 * j.height() as u64 <= 80_000_000,
            "dimensions"
        );
        let r = j.render_frame(0).map_err(anyhow::Error::from_boxed)?;
        let mut s = r.stream();
        let channels = s.channels() as usize;
        ensure!((1..=4).contains(&channels), "channels");
        let mut v = vec![0u8; j.width() as usize * j.height() as usize * channels];
        ensure!(s.write_to_buffer(&mut v) == v.len(), "decode");
        let rgb = v
            .chunks_exact(channels)
            .flat_map(|p| {
                let a = if channels % 2 == 0 {
                    p[channels - 1]
                } else {
                    255
                };
                let c = if channels < 3 {
                    [p[0]; 3]
                } else {
                    [p[0], p[1], p[2]]
                };
                c.map(|x| (x as u16 * a as u16 / 255) as u8)
            })
            .collect();
        DynamicImage::ImageRgb8(RgbImage::from_raw(j.width(), j.height(), rgb).context("rgb")?)
    } else {
        use image::ImageDecoder;
        let mut d = image::ImageReader::new(std::io::Cursor::new(data))
            .with_guessed_format()?
            .into_decoder()?;
        ensure!(d.total_bytes() < 320_000_000, "dimensions");
        let orientation = d.orientation()?;
        let mut im = DynamicImage::from_decoder(d)?;
        im.apply_orientation(orientation);
        im
    };
    out.meta = json!({"width":image.width(),"height":image.height(),"codec":kind,"duration_ms":0,"decoder":"image"});
    let mut rgba = image.thumbnail(512, 512).to_rgba8();
    for p in rgba.pixels_mut() {
        let a = p[3];
        for x in &mut p.0[..3] {
            *x = (*x as u16 * a as u16 / 255) as u8
        }
    }
    Ok(DynamicImage::ImageRgba8(rgba).into_rgb8())
}
type Ref = *const c_void;
#[link(name = "ImageIO", kind = "framework")]
unsafe extern "C" {
    fn CGImageSourceCreateWithData(d: Ref, opts: Ref) -> Ref;
    fn CGImageSourceCreateThumbnailAtIndex(src: Ref, i: usize, o: Ref) -> Ref;
    static kCGImageSourceCreateThumbnailFromImageAlways: Ref;
    static kCGImageSourceCreateThumbnailWithTransform: Ref;
}
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFDataCreate(a: Ref, b: *const u8, n: isize) -> Ref;
    fn CFRelease(p: Ref);
    static kCFBooleanTrue: Ref;
    fn CFDictionaryCreate(a: Ref, k: *const Ref, v: *const Ref, n: isize, kc: Ref, vc: Ref) -> Ref;
}
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGImageGetWidth(p: Ref) -> usize;
    fn CGImageGetHeight(p: Ref) -> usize;
    fn CGColorSpaceCreateDeviceRGB() -> Ref;
    fn CGBitmapContextCreate(
        data: *mut u8,
        w: usize,
        h: usize,
        bits: usize,
        row: usize,
        space: Ref,
        flags: u32,
    ) -> Ref;
    fn CGContextDrawImage(c: Ref, rect: Rect, p: Ref);
}
#[repr(C)]
struct Rect(f64, f64, f64, f64);
struct Owned(Ref);
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { CFRelease(self.0) }
    }
}
fn owned(p: Ref) -> Result<Owned> {
    ensure!(!p.is_null(), "imageio");
    Ok(Owned(p))
}
fn heic(b: &[u8], out: &mut Media) -> Result<RgbImage> {
    unsafe {
        let data = owned(CFDataCreate(null(), b.as_ptr(), b.len() as isize))?;
        let src = owned(CGImageSourceCreateWithData(data.0, null()))?;
        let keys = [
            kCGImageSourceCreateThumbnailFromImageAlways,
            kCGImageSourceCreateThumbnailWithTransform,
        ];
        let opts = owned(CFDictionaryCreate(
            null(),
            keys.as_ptr(),
            [kCFBooleanTrue; 2].as_ptr(),
            2,
            null(),
            null(),
        ))?;
        let im = owned(CGImageSourceCreateThumbnailAtIndex(src.0, 0, opts.0))?;
        let (w, h) = (CGImageGetWidth(im.0), CGImageGetHeight(im.0));
        ensure!(w > 0 && h > 0 && w <= 32000 && h <= 32000, "dimensions");
        out.meta = json!({"width":w,"height":h,"codec":"heic","duration_ms":0,"decoder":"ImageIO"});
        let factor = (512. / w.max(h) as f64).min(1.);
        let (w, h) = (
            (w as f64 * factor).round() as usize,
            (h as f64 * factor).round() as usize,
        );
        let mut buf = vec![0; w * h * 4];
        let space = owned(CGColorSpaceCreateDeviceRGB())?;
        let c = owned(CGBitmapContextCreate(
            buf.as_mut_ptr(),
            w,
            h,
            8,
            w * 4,
            space.0,
            1,
        ))?;
        CGContextDrawImage(c.0, Rect(0., 0., w as f64, h as f64), im.0);
        Ok(RgbImage::from_raw(
            w as u32,
            h as u32,
            buf.chunks_exact(4)
                .flat_map(|p| p[..3].iter().copied())
                .collect(),
        )
        .context("rgb")?)
    }
}
pub fn decode(
    src: &mut dyn Source,
    opt: Options,
    guard: &Guard,
    mut emit: impl FnMut(i64, RgbImage, bool, bool) -> Result<()>,
) -> Result<Media> {
    let mut m = Media::default();
    let size = src.seek(SeekFrom::End(0))? as i64;
    src.rewind()?;
    let mut buf = [0; 32];
    let n = src.read(&mut buf)?;
    src.rewind()?;
    let b = &buf[..n];
    let kind = if b.starts_with(&[255, 10]) || b.get(4..8) == Some(b"JXL ") {
        Some("jxl".to_owned())
    } else if matches!(b.get(8..12), Some(b"heic" | b"heix" | b"mif1" | b"avif")) {
        Some("heic".to_owned())
    } else {
        image::guess_format(b)
            .ok()
            .map(|f| format!("{f:?}").to_lowercase())
    };
    if let Some(k) = kind {
        ensure!(opt.video && size <= 256 * 1024 * 1024, "image");
        let mut data = vec![0; size as usize];
        src.read_exact(&mut data)?;
        let rgb =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| picture(&data, &k, &mut m)))
                .map_err(|_| anyhow::anyhow!("image"))??;
        emit(0, rgb, true, true)?;
        if k == "jxl" {
            m.meta["jpeg_reconstructed"] = json!(!m.jpeg.is_empty())
        }
        return Ok(m);
    }
    let mut io = Io { src, size };
    let (handle, _buffer) = open(&mut io)?;
    let mut input = handle;
    let start = unsafe { (*input.as_ptr()).start_time };
    let zero = if start == AV_NOPTS_VALUE {
        0
    } else {
        start / 1000
    };
    let mut video = None;
    let mut audio = None;
    let mut rotation = 0;
    let mut interval = 40;
    m.meta = json!({"bitrate":input.bit_rate()});
    if opt.video
        && let Some(s) = input.streams().best(Type::Video)
        && !s
            .disposition()
            .contains(format::stream::Disposition::ATTACHED_PIC)
    {
        let c = context(&s, opt.vt)?;
        let v = c.decoder().video()?;
        rotation = angle(&s);
        let fps = f64::from(s.avg_frame_rate());
        if fps > 0. {
            interval = (1000. / fps).round() as i64;
        }
        m.meta["fps"] = json!(fps);
        m.meta["codec"] = json!(v.id().name());
        m.meta["width"] = json!(if rotation % 2 == 0 {
            v.width()
        } else {
            v.height()
        });
        m.meta["height"] = json!(if rotation % 2 == 0 {
            v.height()
        } else {
            v.width()
        });
        video = Some((s.index(), 1000. * f64::from(s.time_base()), v));
    }
    if opt.audio
        && let Some(s) = input.streams().best(Type::Audio)
        && let Ok(a) = context(&s, false)?.decoder().audio()
    {
        m.meta["audio_codec"] = json!(a.id().name());
        audio = Some((s.index(), 1000. * f64::from(s.time_base()), a));
    }
    if video.is_none() && audio.is_none() {
        ensure!(
            opt.range.is_some()
                && input.duration() > 0
                && input
                    .streams()
                    .any(|s| matches!(s.parameters().medium(), Type::Video | Type::Audio)),
            "decode"
        );
        m.duration = input.duration() / 1000;
        m.meta["duration_ms"] = json!(m.duration);
        return Ok(m);
    }
    let [lo, hi] = opt.range.unwrap_or([0, i64::MAX]);
    let mut next = opt.preview.unwrap_or(lo);
    if next > 3000 && (opt.preview.is_some() || !opt.audio) {
        let _ = input.seek((next + zero) * 1000, ..(next + zero) * 1000 + 1);
    }
    let mut fine = next;
    let mut res = None;
    let mut count = 0;
    let mut got = false;
    let mut end = 0;
    let mut sample_end = 0;
    loop {
        guard.check()?;
        let mut p = ff::Packet::empty();
        let eof = match p.read(&mut input) {
            Ok(()) => false,
            Err(ff::Error::Eof) => true,
            Err(_) => bail!("packet"),
        };
        if let Some((idx, tb, v)) = &mut video
            && (eof || p.stream() == *idx)
        {
            if eof {
                v.send_eof()?
            } else {
                v.send_packet(&p)?
            }
            let mut f = frame::Video::empty();
            while v.receive_frame(&mut f).is_ok() {
                let t = f
                    .timestamp()
                    .map_or(end, |x| (x as f64 * *tb).round() as i64 - zero);
                ensure!(t.abs() <= 86_400_000, "timestamp");
                let previous_end = end;
                end = t + interval;
                if t < lo || t >= hi || (t < next && (!opt.refine || t < fine)) {
                    continue;
                }
                let primary = t >= next;
                if primary {
                    // A decoder can straddle a 2 Hz grid point without any
                    // missing sample. Require decoded support up to the grid
                    // and arrival within one frame. Timestamps round to ms.
                    if next > lo
                        && t > next
                        && t - next < 500
                        && t - next <= interval + 1
                        && previous_end >= next - 1
                    {
                        m.delays.push((t, t - next));
                    }
                    next += ((t - next) / 500 + 1) * 500;
                }
                fine += ((t - fine) / 100 + 1) * 100;
                m.meta["decoder"] = json!(if f.format() == format::Pixel::VIDEOTOOLBOX {
                    "videotoolbox"
                } else if opt.vt
                    && f.width() >= 1280
                    && matches!(v.id(), codec::Id::H264 | codec::Id::HEVC)
                {
                    "software_fallback"
                } else {
                    "software"
                });
                if count == 0 {
                    m.meta["hardware"] = if f.format() == format::Pixel::VIDEOTOOLBOX {
                        json!(hardware(v))
                    } else {
                        json!(false)
                    };
                    if m.meta["decoder"] == "software_fallback" {
                        m.meta["fallback"] = json!("no_videotoolbox_frame")
                    }
                }
                emit(t, pixels(&f, rotation)?, primary, false)?;
                count += 1;
                if opt.preview.is_some() {
                    return Ok(m);
                }
            }
        }
        if let Some((idx, tb, a)) = &mut audio
            && (eof || p.stream() == *idx)
        {
            let sent = if eof { a.send_eof() } else { a.send_packet(&p) };
            if sent.is_ok() {
                let mut f = frame::Audio::empty();
                while a.receive_frame(&mut f).is_ok() {
                    let t = f
                        .timestamp()
                        .map_or(sample_end, |x| (x as f64 * *tb).round() as i64 - zero);
                    ensure!(t.abs() <= 86_400_000 && f.rate() > 0, "timestamp");
                    sample_end = t + f.samples() as i64 * 1000 / f.rate() as i64;
                    if sample_end <= lo || t >= hi {
                        continue;
                    }
                    let fmt = format::Sample::F32(format::sample::Type::Packed);
                    if res.is_none() {
                        res = ff::software::resampling::Context::get(
                            f.format(),
                            f.channel_layout(),
                            f.rate(),
                            fmt,
                            ff::ChannelLayout::MONO,
                            8000,
                        )
                        .ok()
                    }
                    if let Some(r) = &mut res {
                        let mut samples = frame::Audio::new(
                            fmt,
                            f.samples() * 8000 / f.rate() as usize + 256,
                            ff::ChannelLayout::MONO,
                        );
                        if r.run(&f, &mut samples).is_ok() && samples.samples() > 0 {
                            let xs = samples.plane::<f32>(0);
                            let from = ((lo - t).max(0) * 8) as usize;
                            let to =
                                (hi.saturating_sub(t).saturating_mul(8) as usize).min(xs.len());
                            if from >= to {
                                continue;
                            }
                            if !got {
                                m.audio_start = t.max(lo);
                                got = true
                            }
                            let pos = ((t.max(lo) - m.audio_start).max(0) * 8) as usize;
                            ensure!(pos <= 8000 * 3600 * 8, "duration");
                            if pos > m.audio.len() + 256 {
                                m.audio.resize(pos, 0.)
                            }
                            m.audio.extend_from_slice(&xs[from..to]);
                        }
                    }
                }
            }
        }
        if eof {
            break;
        }
    }
    ensure!(
        count > 0 || got || (opt.range.is_some() && (end > 0 || input.duration() > 0)),
        "decode"
    );
    m.duration = if count > 0 { end } else { sample_end.max(end) };
    if input.duration() > 0
        && (count == 0 && opt.range.is_some() || (input.duration() / 1000 - m.duration).abs() < 500)
    {
        m.duration = input.duration() / 1000
    }
    m.meta["duration_ms"] = json!(m.duration);
    Ok(m)
}

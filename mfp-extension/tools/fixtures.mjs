import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdir, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {join} from "node:path";
import {deflateSync} from "node:zlib";

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Array.from({length: 256}, (_, initial) => {
  let value = initial;
  for (let index = 0; index < 8; index++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

function chunk(name, content) {
  const labelled = Buffer.concat([Buffer.from(name), content]);
  let crc = 0xffffffff;
  for (const byte of labelled) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
  size.writeUInt32BE(content.length);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([size, labelled, checksum]);
}

function png(width, height, variant = "base") {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const scanline = 1 + 3 * width;
  const pixels = Buffer.alloc(scanline * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * scanline + x * 3 + 1;
      pixels[offset] = (x + y * 2) & 255;
      pixels[offset + 1] = (x * 3 + y) & 255;
      pixels[offset + 2] = (x * 5 + y * 7) & 255;
    }
  }
  if (variant === "middle") pixels[220 * scanline + 5] ^= 31;
  if (variant === "miss") pixels[5] ^= 31;
  if (variant === "alias") pixels[7] ^= 39;
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(pixels, {level: 0})), chunk("IEND", Buffer.alloc(0))]);
}

export const samples = {base: png(512, 384), middle: png(512, 384, "middle"),
  miss: png(512, 384, "miss"), short: png(128, 96), alias: png(512, 384, "alias"), icon: png(16, 16)};
samples.size = Buffer.concat([samples.base, Buffer.from("synthetic trailing byte group")]);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export async function writeSamples(root) {
  await mkdir(root, {mode: 0o700});
  const stats = [];
  for (const [name, buffer] of Object.entries(samples)) {
    await writeFile(join(root, `${name}.png`), buffer);
    stats.push({name, bytes: buffer.length, digest: digest(buffer.subarray(0, 262144)), whole: digest(buffer)});
  }
  await writeFile(join(root, "sample-stats.json"), JSON.stringify(stats, null, 2));
  return stats;
}

const pageLogic = `
async function discover() {
  const mode = document.body.dataset.mode;
  if (['blob-pair', 'blob-frame'].includes(mode)) {
    const urls = await Promise.all(['a', 'b'].map(async name => {
      const response = await fetch('/objects/' + name + '?synthetic_signature=hidden');
      return URL.createObjectURL(await response.blob());
    }));
    const iframe = document.querySelector('iframe');
    if (iframe && iframe.contentWindow.location.pathname !== '/case/empty') {
      await new Promise(resolve => iframe.addEventListener('load', resolve, {once: true}));
    }
    const root = iframe ? iframe.contentDocument.body : document.body;
    await Promise.all(urls.map(async url => {
      const video = root.ownerDocument.createElement('video');
      video.muted = true;
      video.loop = true;
      video.src = url;
      root.append(video);
      await video.play();
    }));
    document.body.dataset.signal = 'playing';
    return;
  }
  if (mode === 'dynamic') {
    setTimeout(() => {
      const image = new Image(); image.id = 'sample'; image.src = '/media/base'; document.body.append(image);
    }, 120);
    return;
  }
  if (mode === 'drm') {
    try {
      const system = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{initDataTypes: ['webm'], videoCapabilities: [{contentType: 'video/webm; codecs="vp8"'}]}]);
      await document.querySelector('video').setMediaKeys(await system.createMediaKeys());
      document.body.dataset.signal = 'mediaKeys';
      document.querySelector('video').src = URL.createObjectURL(new MediaSource());
    } catch (error) { document.body.dataset.signal = error.name; }
    return;
  }
  if (!['hls','dash','ambiguous','frames'].includes(mode)) return;
  const player = document.querySelector('video');
  if (player) player.src = URL.createObjectURL(new MediaSource());
  if (mode === 'hls' || mode === 'ambiguous' || mode === 'frames') await fetch('/stream/play.m3u8');
  if (mode === 'dash' || mode === 'ambiguous') await fetch('/stream/manifest');
  document.body.dataset.signal = 'observed';
}
void discover();
`;

function testPage(mode, secondary) {
  let content = "";
  if (mode === "blob-frame") content = `<iframe src="/case/empty"></iframe>`;
  else if (mode === "blob-pair") content = "";
  else if (mode === "srcset") content = `<img src="/media/icon" sizes="128px" srcset="/media/w-small 128w, /media/w-large 512w"><img src="/media/x-small" srcset="/media/x-small 1x, /media/x-large 2x"><img src="/media/icon">`;
  else if (mode === "srcset-width") content = `<img sizes="128px" srcset="/media/w-small 128w, /media/w-large 512w">`;
  else if (mode === "srcset-density") content = `<img srcset="/media/x-small 1x, /media/x-large 2x">`;
  else if (["hls", "dash", "ambiguous", "drm"].includes(mode)) content = `<video muted></video>`;
  else if (mode === "video") content = `<video muted preload="metadata" src="/media/video"></video>`;
  else if (mode === "frames") content = `<iframe src="/case/empty-blob"></iframe>`;
  else if (mode === "empty-blob") content = `<video muted src="blob:${secondary}/00000000-0000-4000-a000-000000000003"></video>`;
  else if (mode === "cross-origin") content = `<img src="${secondary}/media/base">`;
  else if (mode !== "empty" && mode !== "dynamic") content = `<img id="sample" src="/media/${mode}?synthetic_parameter=never-show">`;
  return `<!doctype html><html lang="zh-CN"><title>合成媒体页</title><body data-mode="${mode}">${content}<script src="/fixture.js"></script></body></html>`;
}

const fallback = new Set(["ignore", "denied", "size-unknown", "redirect", "encoded", "invalid", "short-body", "timeout",
  "w-large", "x-large"]);
const small = new Set(["w-small", "x-small"]);

export async function loopback() {
  const traffic = [];
  const streams = [];
  const makeClip = (filter) => spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
    filter, "-t", "1", "-an", "-c:v", "libvpx", "-f", "webm", "pipe:1"],
    {maxBuffer: 1_048_576, timeout: 6000});
  const clip = makeClip("testsrc2=size=160x96:rate=12");
  const second = makeClip("testsrc2=size=160x96:rate=12,hue=h=90");
  if (second.status !== 0 || !second.stdout.length) throw new Error("failed to generate second synthetic WebM");
  const blobTraffic = [];
  if (clip.status !== 0 || !clip.stdout.length) throw new Error("failed to generate synthetic WebM");
  let origin, other;
  function handler(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    if (path.startsWith("/case/")) {
      const mode = path.slice(6);
      if (!/^[a-z-]+$/.test(mode)) return res.writeHead(404).end();
      return res.writeHead(200, {"Content-Type": "text/html; charset=utf-8"}).end(testPage(mode, mode === "empty-blob" ? origin : other));
    }
    if (path === "/fixture.js") return res.writeHead(200, {"Content-Type": "text/javascript"}).end(pageLogic);
    if (path === "/stream/play.m3u8" || path === "/stream/manifest") {
      const hls = path.endsWith(".m3u8");
      streams.push({kind: hls ? "hls" : "dash", method: req.method});
      return res.writeHead(200, {"Content-Type": hls ? "text/plain" : "application/dash+xml", "Cache-Control": "no-store"})
        .end(hls ? "#EXTM3U\n#EXT-X-ENDLIST\n" : "<MPD/>");
    }
    if (path === "/objects/a" || path === "/objects/b") {
      const body = path.endsWith("/a") ? clip.stdout : second.stdout;
      const digest = createHash("sha256").update(body).digest("base64");
      res.writeHead(200, {"Content-Type": "video/webm", "Content-Length": body.length,
        "Cache-Control": "no-store", "Content-Digest": `sha-256=:${digest}:`});
      res.end(body, () => blobTraffic.push({object: path.at(-1), bytes: body.length, method: req.method}));
      return;
    }
    if (!path.startsWith("/media/")) return res.writeHead(404).end();
    const mode = path.slice(7);
    const body = mode === "video" ? clip.stdout : Object.hasOwn(samples, mode) ? samples[mode] :
      fallback.has(mode) ? samples.base : small.has(mode) ? samples.short : undefined;
    if (!body) return res.writeHead(404).end();
    const range = req.headers.range;
    const entry = {site: req.socket.localPort, media: mode, method: req.method, range: range ?? null,
      browserElement: ["image", "video"].includes(req.headers["sec-fetch-dest"]), status: 0, bodyBytes: 0, finished: false};
    traffic.push(entry);
    res.once("finish", () => { entry.finished = true; });
    const head = (status, headers) => { entry.status = status; res.writeHead(status, {"Content-Type": mode === "video" ? "video/webm" : "image/png", "Cache-Control": "no-store", ...headers}); };
    const write = (bytes, complete = false) => {
      res.write(bytes, error => { if (!error) entry.bodyBytes += bytes.length; });
      if (complete) res.end();
    };
    if (req.method === "HEAD") {
      if (mode === "denied") { head(403); return res.end(); }
      if (mode === "redirect") { head(302, {Location: `${other}/media/base`}); return res.end(); }
      if (mode === "timeout") return setTimeout(() => { if (!res.destroyed) res.destroy(); }, 6600).unref();
      head(200, {...mode === "size-unknown" ? {} : {"Content-Length": body.length},
        ...(mode === "encoded" ? {"Content-Encoding": "gzip"} : {})});
      return res.end();
    }
    if (!range) {
      head(200, {"Content-Length": body.length});
      return write(body, true);
    }
    const number = /^bytes=(\d+)-(\d*)$/.exec(range);
    const offset = number ? Number(number[1]) : -1;
    const end = number?.[2] ? Number(number[2]) : body.length - 1;
    if (offset < 0 || end < offset || end >= body.length || (!entry.browserElement && offset !== 0)) { head(416); return res.end(); }
    if (mode === "ignore") {
      head(200, {"Content-Length": body.length});
      write(body.subarray(0, 4096));
      let position = 4096;
      const paced = setInterval(() => {
        if (res.destroyed || position >= body.length) { clearInterval(paced); if (!res.destroyed) res.end(); return; }
        write(body.subarray(position, position + 4096));
        position += 4096;
      }, 35);
      return;
    }
    head(206, {"Content-Range": `bytes ${offset}-${mode === "invalid" ? end - 1 : end}/${body.length}`, "Content-Length": end - offset + 1});
    if (mode === "short-body") {
      write(body.subarray(0, 8192));
      return setTimeout(() => res.destroy(), 150).unref();
    }
    return write(body.subarray(offset, end + 1), true);
  }
  const primary = createServer(handler), secondary = createServer(handler);
  await Promise.all([primary, secondary].map(server => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  })));
  origin = `http://127.0.0.1:${primary.address().port}`;
  other = `http://127.0.0.1:${secondary.address().port}`;
  return {origin, other, traffic, streams, blobTraffic, videoBytes: clip.stdout.length, close: () => Promise.all([primary, secondary].map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })))};
}

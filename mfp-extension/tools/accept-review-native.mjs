import {boundaries, smaller, expiry} from "./accept-revocation.mjs";
import {cp} from "node:fs/promises";
import {repeatedScene} from "./repeated-scene.mjs";
import {execFileSync} from "node:child_process";
import {parseArgs} from "node:util";
import {mkdir, copyFile} from "node:fs/promises";
import {resolve, join} from "node:path";
import {exercise} from "./accept-review.mjs";
import {checkPreflight} from "./accept-preflight.mjs";
import {ChromeTest} from "./chrome-test.mjs";
import {start} from "./isolated.mjs";

const {values: args} = parseArgs({
  options: Object.fromEntries(["output", "unpacked", "baseline", "expiry"].map((k) => [k, {type: "string"}])),
});
const output = resolve(args.output),
  profile = join(output, "profile"),
  media = join(output, "media");
for (const path of [output, profile, media]) await mkdir(path, {mode: 0o700});
const exec = (file, args) => execFileSync(file, args, {cwd: media, stdio: "pipe"});
const ffmpeg = (...args) => exec("ffmpeg", ["-v", "error", "-nostdin", ...args]);
ffmpeg("-f", "lavfi", "-i", "testsrc2=size=640x360", "-frames:v", "1", "image.png");
ffmpeg(
  "-f",
  "lavfi",
  "-i",
  "testsrc2=size=432x288:rate=15",
  "-f",
  "lavfi",
  "-i",
  "aevalsrc=0.14*sin(2*PI*(245*t+1.8*t*t))+0.09*sin(2*PI*(560*t+2.7*t*t)):s=44100",
  "-t",
  "56",
  "-c:v",
  "libx264",
  "-preset",
  "ultrafast",
  "-crf",
  "30",
  "-g",
  "30",
  "-sc_threshold",
  "0",
  "-pix_fmt",
  "yuv420p",
  "-c:a",
  "aac",
  "-b:a",
  "80k",
  "-movflags",
  "+faststart",
  "video.mp4",
);
ffmpeg(
  "-ss",
  "6",
  "-i",
  "video.mp4",
  "-t",
  "16",
  "-an",
  "-c:v",
  "libx264",
  "-preset",
  "ultrafast",
  "-g",
  "30",
  "clip.mp4",
);
const items = [];

for (const [file, rel] of [
  ["archive-image", "image.png"],
  ["paired-image", "pair-image.png"],
  ["protected", "protected.png"],
  ["third", "third.png"],
  ["archive-video", "video.mp4"],
  ["paired-video", "pair-video.mp4"],
  ["excerpt", "clip.mp4"],
]) {
  if (["paired-image", "protected", "third"].includes(file)) await copyFile(join(media, "image.png"), join(media, rel));
  if (file === "paired-video") await copyFile(join(media, "video.mp4"), join(media, rel));
  items.push({file, rel, ...(file === "protected" ? {class: "photos", eligible: false} : {})});
}

repeatedScene(ffmpeg);
items.push(
  {file: "twice", rel: "twice.mp4"},
  {file: "unit", rel: "unit.mp4"},
  {file: "equal-shot", rel: "equal-shot.png"},
);
exec("ffmpeg", [
  "-v",
  "error",
  "-nostdin",
  "-f",
  "lavfi",
  "-i",
  "mandelbrot=size=512x384",
  "-frames:v",
  "1",
  "still.jpg",
]);
exec("cjxl", ["still.jpg", "reversible.jxl", "--lossless_jpeg=1"]);
items.push({file: "jpeg", rel: "still.jpg"}, {file: "jxl", rel: "reversible.jxl"});
// Two active registrations of one inode, plus a distinct byte-identical file.
exec("ffmpeg", [
  "-v",
  "error",
  "-nostdin",
  "-f",
  "lavfi",
  "-i",
  "testsrc=size=352x240",
  "-frames:v",
  "1",
  "shared.png",
]);
await copyFile(join(media, "shared.png"), join(media, "independent.png"));
items.push(
  {file: "shared", rel: "shared.png"},
  {file: "independent", rel: "independent.png"},
  {file: "alias", rel: "shared.png"},
);
const inbox = join(output, "inbox");
await mkdir(inbox, {mode: 0o700});
for (const [file, name] of [
  ["still.jpg", "duplicate.jpg"],
  ["still.jpg", "changed.jpg"],
  ["shared.png", "hidden.png"],
  ["video.mp4", "switch.mp4"],
])
  await copyFile(join(media, file), join(inbox, name));
ffmpeg("-ss", "10", "-i", "video.mp4", "-t", "17", "-c", "copy", join(inbox, "part.mp4"));
ffmpeg("-f", "lavfi", "-i", "color=black:size=352x240:d=6", "-an", "-c:v", "libx264", join(inbox, "black.mp4"));
ffmpeg(
  "-f",
  "lavfi",
  "-i",
  "nullsrc=size=512x384",
  "-vf",
  "geq=lum='126+60*sin(X/8)+56*cos(Y/14)':cb='128+85*sin((X+Y)/25)':cr='128+75*cos(X*Y/300)'",
  "-frames:v",
  "1",
  join(inbox, "distinct.png"),
);
await copyFile(join(inbox, "distinct.png"), join(media, "advance.png"));
const extension = join(output, "extension");
await cp(resolve(args.baseline ?? args.unpacked), extension, {recursive: true});
const chrome = new ChromeTest(profile);
let service;
try {
  const {id} = await chrome.command("Extensions.loadUnpacked", {path: extension});
  service = await start({id, output, media, items, profile, inbox});
  if (args.baseline) {
    const before = join(output, "before");
    await mkdir(before);
    await checkPreflight({chrome, id, output: before, service, inbox, baseline: true});
    await cp(resolve(args.unpacked), extension, {recursive: true});
  }
  await exercise({chrome, id, output, service, media});
  await checkPreflight({chrome, id, output, service, inbox});
  await smaller({chrome, id, output, service});
  await boundaries({chrome, id, service, output});
  if (args.expiry === "natural") await expiry({chrome, id, service, output});
} finally {
  try {
    await chrome.close(join(output, "chrome.log"));
  } finally {
    await service?.close();
  }
}

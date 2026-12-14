import assert from "node:assert/strict";
import {spawn, execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdir, readdir, writeFile, readFile, realpath} from "node:fs/promises";
import {join, sep} from "node:path";
import {tmpdir} from "node:os";
import {createHash} from "node:crypto";

export async function start({output, profile, id, media, items, inbox}) {
  const {MFP, MODEL, MFP_SHA, DEVICE = "metal"} = process.env;
  const digest = async (path) =>
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  const temp = await realpath(tmpdir());
  assert.ok(temp !== sep && (await realpath(output)).startsWith(temp + sep));
  assert.equal(await digest(MFP), MFP_SHA);
  assert.equal(await digest(MODEL), "9f26bd4c848cc19b73d2ae92eea6e04886f61a7b764ceb7a13aeee62e6a6db56");
  const state = join(output, "state"),
    nmh = join(profile, "NativeMessagingHosts");
  await mkdir(state, {mode: 0o700});
  await mkdir(nmh, {mode: 0o700, recursive: true});
  assert.deepEqual(await readdir(nmh), []);
  const exec = (op, args = [], input) =>
    JSON.parse(execFileSync(MFP, [op, state, ...args], {input, encoding: "utf8", maxBuffer: 2 ** 22, timeout: 150000}));
  const roots = JSON.stringify({library: media, inbox: {dir: inbox, query_only: true}});
  const library = exec("init", [roots, MODEL, id, DEVICE]).library;
  assert.equal(exec("register", [nmh]).registered, true);
  const registration = JSON.parse(await readFile(join(nmh, "org.local.mfp.json"), "utf8"));
  assert.deepEqual(registration.allowed_origins, ["chrome-extension://" + id + "/"]);
  assert.equal(registration.path, join(state, "mfp"));
  assert.equal(await digest(join(state, "mfp")), await digest(MFP));
  const t = performance.now();
  const host = spawn(MFP, ["serve", state], {stdio: ["ignore", "pipe", "inherit"]});
  const exit = once(host, "exit");
  const close = async () => {
    host.kill();
    await exit;
  };
  try {
    const [line] = await once(host.stdout, "data", {signal: AbortSignal.timeout(15000)});
    assert.ok(JSON.parse(line).ready);
    const boot_ms = performance.now() - t;
    let serial = 0;
    const call = (op, payload = {}) => {
      const r = exec("call", [], JSON.stringify({v: 2, id: String(++serial), op, ...payload}) + "\n");
      assert.ok(r.ok, r.error);
      return r.result;
    };
    const stats = [];
    for (const item of items) {
      const start = performance.now();
      const r = call("put", {
        root: "library",
        tx: item.file,
        expect: null,
        materialized: true,
        class: "local",
        eligible: true,
        ...item,
      });
      stats.push({file: r.file, ms: performance.now() - start, state: r.state});
    }
    const info = call("status");
    assert.ok(info.complete && info.pending === 0);
    assert.ok(
      info.device?.available && info.device.requested === DEVICE && info.device.backend === DEVICE,
      JSON.stringify(info.device),
    );
    const page = call("groups", {after: 0});
    assert.ok(page.complete && page.pending === 0 && page.next === null);
    await writeFile(
      join(output, "seed.json"),
      JSON.stringify({device: info.device, boot_ms, stats, sha256: await digest(MFP)}, null, 2),
    );
    return {library, page, call, close, host};
  } catch (e) {
    await close();
    throw e;
  }
}

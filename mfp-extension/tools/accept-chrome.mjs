import assert from "node:assert/strict";
import {spawn, spawnSync} from "node:child_process";
import {chmod, mkdir, readFile, realpath, writeFile} from "node:fs/promises";
import {dirname, join, resolve, sep} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {ChromeTest, until} from "./chrome-test.mjs";
import {loopback, writeSamples} from "./fixtures.mjs";

const tree = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const adapter = join(tree, "media-fingerprint/native3a");
const {values: args} = parseArgs({options: {
  unpacked: {type: "string"}, output: {type: "string"}, chrome: {type: "string"}, python: {type: "string", default: "python3"},
  fixture: {type: "boolean"}, samples: {type: "boolean"}, "mfp-root": {type: "string"},
  catalog: {type: "string"}, config: {type: "string"},
}});

async function outside(value) {
  const target = resolve(value);
  const normalized = join(await realpath(dirname(target)), target.split(sep).at(-1));
  assert.ok(normalized !== tree && !normalized.startsWith(tree + sep), "output and local install must be outside the source tree");
  return normalized;
}

function run(options) {
  const process = spawnSync(args.python, ["-B", join(adapter, "register.py"), ...options], {encoding: "utf8", timeout: 6000});
  assert.equal(process.status, 0, process.stderr || "registration command failed");
  return process.stdout.trim();
}

async function startDaemon(output, runtime, records, missing = false) {
  const catalogue = missing ? join(output, "missing-catalog") : args.catalog;
  const options = args.fixture && !missing
    ? [join(adapter, "test_native.py"), "--fixture", runtime, "--records", records]
    : [join(adapter, "local.py"), "serve", "--runtime", runtime, "--config", args.config ?? join(output, "unused.toml"),
       "--catalog", catalogue, ...(args["mfp-root"] ? ["--mfp-root", args["mfp-root"]] : [])];
  const child = spawn(args.python, ["-B", ...options], {stdio: ["ignore", "pipe", "pipe"]});
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", value => { stdout += value; });
  child.stderr.setEncoding("utf8").on("data", value => { stderr += value; });
  const exited = new Promise(resolve => child.once("close", resolve));
  try {
    await until("mfpd ready", () => {
      if (child.exitCode !== null) throw new Error(stderr.trim());
      return /^mfpd (fixture )?ready/m.test(stdout);
    }, 4000);
  } catch (error) {
    child.kill();
    await exited;
    throw error;
  }
  return async () => {
    child.kill();
    const forced = setTimeout(() => child.kill("SIGKILL"), 4000);
    const status = await exited;
    clearTimeout(forced);
    await writeFile(join(output, missing ? "daemon-missing.log" : "daemon.log"), stdout + stderr);
    assert.equal(status, 0, "mfpd exited cleanly");
  };
}

const popupRows = `Array.from(document.querySelectorAll('#rows > li'), element => ({
  code: element.dataset.code, text: element.innerText,
  counts: Array.from(element.querySelector('.count').textContent.replaceAll(',', '').matchAll(/\\d+/g), item => Number(item[0]))
}))`;

async function closePopup(chrome, popup) {
  try { await chrome.evaluate(popup.session, "window.close()"); } catch { /* target closed */ }
  await until("closed toolbar popup", async () => !(await chrome.targets("page")).some(target => target.targetId === popup.targetId));
}

async function startOptions(chrome, id) {
  const page = await chrome.page(`chrome-extension://${id}/options.html`);
  await until("rendered settings", () => chrome.evaluate(page.session, "Boolean(document.querySelector('input:checked'))"));
  return page;
}

async function accept(output, unpacked, records) {
  const profile = join(output, "profile"), runtime = join(output, "runtime");
  await Promise.all([mkdir(profile, {mode: 0o700}), mkdir(runtime, {mode: 0o700})]);
  const server = await loopback();
  const chrome = new ChromeTest(profile, args.chrome);
  let daemon, id, registration;
  const report = {backend: args.fixture ? "synthetic adapter fixture" : "mfp shallow CLI", cases: []};
  try {
    report.chrome = (await chrome.command("Browser.getVersion")).product;
    ({id} = await chrome.command("Extensions.loadUnpacked", {path: unpacked}));
    registration = ["--extension-id", id, "--profile", profile, "--runtime", runtime];
    report.registration = {dryRun: JSON.parse(run(["install", "--dry-run", ...registration])),
      installed: JSON.parse(run(["install", ...registration]))};
    daemon = await startDaemon(output, runtime, records);
    report.registration.checked = JSON.parse(run(["check", ...registration]));

    const page = await chrome.page("about:blank");
    const navigate = async name => {
      const url = `${server.origin}/case/${name}`;
      await chrome.command("Page.bringToFront", {}, page.session);
      await chrome.navigate(page.session, url);
      return url;
    };
    const first = await navigate("base");
    let popup = await chrome.popup(id, page, first);
    await until("no initial site grant", () => chrome.evaluate(popup.session,
      "document.querySelector('#access').textContent === '本站尚未授权'"));
    const permissions = await chrome.evaluate(popup.session, "chrome.permissions.getAll()");
    assert.deepEqual(permissions.origins, []);
    assert.equal(permissions.permissions.includes("tabs"), false);
    assert.equal(server.traffic.some(entry => entry.method === "HEAD"), false);
    await chrome.capture(popup.session, join(output, "01-site-disabled.png"));
    await closePopup(chrome, popup);

    // Headless has no native permission confirmation UI. Use Chrome's own extension
    // settings to permit exactly the loopback host, then exercise the popup's click.
    const management = await chrome.page("chrome://extensions/");
    await until("Chrome extension settings", () => chrome.evaluate(management.session, "Boolean(chrome.developerPrivate?.addHostPermission)"));
    await chrome.evaluate(management.session, `chrome.developerPrivate.addHostPermission(${JSON.stringify(id)}, 'http://127.0.0.1/*')`);
    await chrome.command("Target.closeTarget", {targetId: management.targetId});
    popup = await chrome.popup(id, page, first);
    await until("extension still requires its own opt-in", () => chrome.evaluate(popup.session,
      "document.querySelector('#access').textContent === '本站尚未授权'"));
    const firstTraffic = server.traffic.length;
    await chrome.evaluate(popup.session, "document.querySelector('#permission').click()", true);
    report.permission = "Chrome settings allowed the loopback host; popup authorized the exact origin via a DevTools user gesture";

    async function verify(name, expected, counts, popup, start, screenshot) {
      const after = await until(`UI ${name} (${expected.join(", ")})`, async () => {
        const rows = await chrome.evaluate(popup.session, popupRows);
        return expected.every(code => rows.filter(row => row.code === code).length >= expected.filter(value => value === code).length) && rows;
      }, 11_000);
      await delay(100);
      const logs = server.traffic.slice(start).filter(entry => !entry.browserElement);
      if (counts) {
        const [requests, bytes] = counts;
        assert.deepEqual(after.find(row => row.code === expected[0]).counts, [requests, bytes], name);
        assert.equal(logs.length, requests, `${name}: application and server request counts differ`);
        if (requests === 2 && (bytes > 0 || ["range_ignored", "range_invalid"].includes(expected[0]))) {
          assert.ok(logs[1].range?.startsWith("bytes=0-"));
        }
        const sent = logs.reduce((total, entry) => total + entry.bodyBytes, 0);
        if (bytes > 0) assert.equal(sent, bytes, `${name}: complete or partial browser-read and server-sent bytes differ`);
        else if (expected[0] === "range_ignored") assert.ok(sent < 262144, "no full response for ignored Range");
      }
      assert.equal(after.some(row => row.text.includes("synthetic_parameter") || row.text.includes("never-show")), false);
      report.cases.push({name, rows: after, requests: logs});
      if (screenshot) await chrome.capture(popup.session, join(output, screenshot));
      return after;
    }

    async function scenario(name, expected, counts, screenshot) {
      const start = server.traffic.length;
      const url = await navigate(name);
      const opened = await chrome.popup(id, page, url);
      try { return await verify(name, expected, counts, opened, start, screenshot); }
      catch (error) {
        report.cases.push({name, failed: error.message, popup: await chrome.evaluate(opened.session, "document.body.innerText"),
          session: await chrome.evaluate(opened.session, "chrome.storage.session.get(null)")});
        await chrome.capture(opened.session, join(output, `failed-${name}.png`));
        throw error;
      } finally { await closePopup(chrome, opened); }
    }

    await verify("base", ["hit"], [2, 262144], popup, firstTraffic, "02-hit.png");
    const initial = await chrome.evaluate(popup.session, "chrome.permissions.getAll()");
    assert.deepEqual(initial.origins, ["http://127.0.0.1/*"]);
    const tabId = await chrome.evaluate(popup.session, "chrome.tabs.query({active:true,lastFocusedWindow:true}).then(tabs=>tabs[0].id)");
    const worker = await until("service worker", async () => (await chrome.targets("service_worker")).find(target => target.url.endsWith("/worker.js")));
    const workerSession = await chrome.attach(worker.targetId);
    assert.equal(await chrome.evaluate(workerSession, `chrome.action.getBadgeText({tabId:${tabId}})`), "疑");
    await chrome.command("Target.detachFromTarget", {sessionId: workerSession});
    await closePopup(chrome, popup);

    const settings = await startOptions(chrome, id);
    assert.equal(await chrome.evaluate(settings.session, "document.querySelector('input:checked').value"), "prompt");
    await chrome.evaluate(settings.session, "document.querySelector('input[value=continue]').click()", true);
    await until("saved continue action", () => chrome.evaluate(settings.session,
      "chrome.storage.local.get('settings').then(value=>value.settings.defaultAction==='continue')"));
    await chrome.capture(settings.session, join(output, "03-settings.png"));
    await chrome.command("Target.closeTarget", {targetId: settings.targetId});

    await scenario("middle", ["hit"], [2, 262144], "04-same-prefix.png");
    popup = await chrome.popup(id, page, `${server.origin}/case/middle`);
    await until("deep verification notice", () => chrome.evaluate(popup.session,
      "document.querySelector('#notice').textContent === '暂未开启更深核验'"));
    await closePopup(chrome, popup);
    await scenario("miss", ["miss"], [2, 262144], "05-shallow-miss.png");
    await scenario("size", ["miss"], [2, 262144]);
    const short = JSON.parse(await readFile(records, "utf8")).find(entry => entry.name === "short");
    await scenario("short", ["hit"], [2, short.bytes]);
    await scenario("alias", ["source_alias"], [2, 262144], "06-source-alias.png");
    await scenario("ignore", ["range_ignored"], [2, 0]);
    await scenario("denied", ["source_denied"], [1, 0]);
    await scenario("size-unknown", ["size_unknown"], [1, 0]);
    await scenario("redirect", ["redirect"], [1, 0]);
    await scenario("encoded", ["encoded"], [1, 0]);
    await scenario("invalid", ["range_invalid"], [2, 0]);
    await scenario("short-body", ["short_body"], [2, 8192]);
    await scenario("timeout", ["timeout"], [1, 0]);
    await scenario("cross-origin", ["source_denied"], [0, 0]);

    const srcset = server.traffic.length;
    const responsive = await scenario("srcset", ["hit", "hit"], undefined, "07-srcset.png");
    assert.equal(responsive.filter(row => row.code === "hit").length, 2);
    assert.deepEqual(server.traffic.slice(srcset).filter(entry => entry.method === "HEAD").map(entry => entry.media).sort(), ["w-large", "x-large"]);
    await scenario("video", ["miss"], [2, server.videoBytes]);
    await scenario("hls", ["blob_candidate"], [0, 0], "08-hls-blob.png");
    await scenario("dash", ["blob_candidate"], [0, 0], "09-dash-blob.png");
    const blobStart = server.blobTraffic.length;
    const blobRows = await scenario("blob-pair", ["blob_verified", "blob_verified"], undefined, "12-blob-pair.png");
    const objects = server.blobTraffic.slice(blobStart);
    assert.deepEqual(objects.map(item => item.object).sort(), ["a", "b"]);
    assert.ok(blobRows.every(row => !row.text.includes("synthetic_signature") && row.counts[0] === 0 && row.counts[1] === 0));
    assert.deepEqual(blobRows.map(row => row.counts.at(-1)).sort(), objects.map(item => item.bytes).sort());
    assert.equal(new Set(blobRows.map(row => /资源 ([a-f0-9-]+)/.exec(row.text)?.[1])).size, 2);
    const otherFrame = await scenario("blob-frame", ["blob_unknown", "blob_unknown"], [0, 0]);
    assert.ok(otherFrame.filter(row => row.code === "blob_unknown").every(row => !row.text.includes("资源 ")));
    await scenario("ambiguous", ["blob_ambiguous"], [0, 0]);
    await scenario("frames", ["blob_unknown", "hls"], [0, 0]);
    await scenario("drm", ["protected"], [0, 0], "10-protected.png");
    assert.equal(await chrome.evaluate(page.session, "document.body.dataset.signal"), "mediaKeys");
    await scenario("dynamic", ["hit"], [2, 262144]);

    const runningWorker = await until("active extension worker", async () => (await chrome.targets("service_worker"))
      .find(target => target.url === `chrome-extension://${id}/worker.js`));
    const beforeRestart = server.traffic.length;
    await chrome.command("ServiceWorker.enable", {}, page.session);
    await chrome.command("ServiceWorker.stopAllWorkers", {}, page.session);
    await until("extension worker stopped", async () => !(await chrome.targets("service_worker"))
      .some(target => target.targetId === runningWorker.targetId));
    popup = await chrome.popup(id, page, `${server.origin}/case/dynamic`);
    await until("reopened popup API", () => chrome.evaluate(popup.session, "typeof chrome.tabs?.sendMessage === 'function'"));
    assert.equal(await chrome.evaluate(popup.session, `chrome.tabs.sendMessage(${tabId}, {type: 'rescan'})`), true);
    await verify("worker restarted, same document", ["hit"], undefined, popup, beforeRestart);
    assert.equal(server.traffic.slice(beforeRestart).some(entry => !entry.browserElement), false);
    report.workerRestart = true;
    await closePopup(chrome, popup);

    const settingsSkip = await startOptions(chrome, id);
    await chrome.evaluate(settingsSkip.session, `(() => { const item = document.querySelector('#sites select'); item.value = 'skip'; item.dispatchEvent(new Event('change')); })()`);
    await until("site override saved", () => chrome.evaluate(settingsSkip.session,
      "chrome.storage.local.get('settings').then(value=>Object.values(value.settings.sites).includes('skip'))"));
    await chrome.command("Target.closeTarget", {targetId: settingsSkip.targetId});
    popup = await chrome.popup(id, page, `${server.origin}/case/dynamic`);
    await until("site skip mode", () => chrome.evaluate(popup.session, "document.querySelector('#mode').textContent === '浅查 · 跳过'"));
    await closePopup(chrome, popup);

    const beforeChange = server.traffic.length;
    await chrome.evaluate(page.session, "document.querySelector('#sample').src = '/media/miss'");
    popup = await chrome.popup(id, page, `${server.origin}/case/dynamic`);
    await verify("image source changed", ["miss"], [2, 262144], popup, beforeChange);
    await chrome.evaluate(page.session, "document.querySelector('#sample').remove()");
    await until("removed image no longer shown", () => chrome.evaluate(popup.session,
      "!document.querySelector('#empty').hidden && document.querySelector('#rows').children.length === 0"));
    await closePopup(chrome, popup);

    await scenario("hls", ["blob_candidate"], [0, 0]);

    const empty = await navigate("empty");
    popup = await chrome.popup(id, page, empty);
    await until("navigation shows no stale rows", () => chrome.evaluate(popup.session,
      "!document.querySelector('#empty').hidden && document.querySelector('#rows').children.length === 0"));
    await closePopup(chrome, popup);

    await chmod(join(runtime, "mfpd.sock"), 0o640);
    try { await scenario("base", ["permission_denied"], [2, 262144]); }
    finally { await chmod(join(runtime, "mfpd.sock"), 0o600); }
    await daemon();
    daemon = undefined;
    await scenario("base", ["host_unavailable"], [2, 262144], "11-host-disconnected.png");
    daemon = await startDaemon(output, runtime, records, true);
    await scenario("base", ["no_index"], [2, 262144]);
    await daemon();
    daemon = undefined;
    report.registration.removed = run(["uninstall", ...registration]);
    await scenario("base", ["host_unavailable"], [2, 262144]);

    await scenario("blob-pair", ["blob_verified", "blob_verified"], undefined);
    popup = await chrome.popup(id, page, `${server.origin}/case/blob-pair`);
    await until("revoke button", () => chrome.evaluate(popup.session, "document.querySelector('#permission').textContent === '撤回'"));
    await chrome.evaluate(popup.session, "document.querySelector('#permission').click()", true);
    await until("revoked", () => chrome.evaluate(popup.session, "document.querySelector('#access').textContent === '本站尚未授权'"));
    assert.equal(await chrome.evaluate(popup.session, "document.querySelector('#rows').children.length"), 0);
    report.originsAfterRevoke = (await chrome.evaluate(popup.session, "chrome.permissions.getAll()")).origins;
    assert.deepEqual(report.originsAfterRevoke, []);
    await closePopup(chrome, popup);
    const before = server.traffic.filter(entry => entry.method === "HEAD").length;
    await navigate("short");
    await delay(350);
    assert.equal(server.traffic.filter(entry => entry.method === "HEAD").length, before);
    report.revoked = true;
    report.passed = true;
  } catch (error) {
    report.failure = error.message;
    throw error;
  } finally {
    await writeFile(join(output, "traffic.json"), JSON.stringify(server.traffic, null, 2));
    await writeFile(join(output, "blob-traffic.json"), JSON.stringify(server.blobTraffic, null, 2));
    await writeFile(join(output, "stream-traffic.json"), JSON.stringify(server.streams, null, 2));
    try {
      if (daemon) await daemon();
      if (report.registration?.installed && !report.registration.removed) report.registration.removed = run(["uninstall", ...registration]);
    } finally {
      await chrome.close(join(output, "chrome.log"));
      await server.close();
      await writeFile(join(output, "results.json"), JSON.stringify(report, null, 2));
    }
  }
}

assert.ok(args.output, "provide --output outside the worktree");
const output = await outside(args.output);
await mkdir(output, {mode: 0o700});
const samples = join(output, "samples");
const stats = await writeSamples(samples);
const byName = Object.fromEntries(stats.map(entry => [entry.name, entry]));
assert.equal(byName.base.digest, byName.middle.digest);
assert.equal(byName.base.bytes, byName.middle.bytes);
assert.notEqual(byName.base.whole, byName.middle.whole);
assert.equal(byName.base.digest, byName.size.digest);
assert.notEqual(byName.base.bytes, byName.size.bytes);
if (args.samples) {
  console.log(samples);
} else {
  assert.ok(args.unpacked && (args.fixture || (args.catalog && args.config && args["mfp-root"])),
    "provide --unpacked and either --fixture or the real --catalog, --config and --mfp-root");
  const records = join(output, "fixture-records.json");
  await writeFile(records, JSON.stringify(["base", "short", "alias"].map(name => ({...byName[name],
    status: name === "alias" ? "source_alias" : "hit"})), null, 2));
  await accept(output, await outside(args.unpacked), records);
  console.log(join(output, "results.json"));
}

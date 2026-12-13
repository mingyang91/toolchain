import assert from "node:assert/strict";
import {mkdir, realpath, writeFile} from "node:fs/promises";
import {dirname, join, resolve, sep} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {ChromeTest, until} from "./chrome-test.mjs";
import {loopback, writeSamples} from "./fixtures.mjs";

const tree = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const {values: args} = parseArgs({options: {
  unpacked: {type: "string"}, output: {type: "string"}, chrome: {type: "string"}, samples: {type: "boolean"},
}});

async function outside(value) {
  const target = resolve(value);
  const normalized = join(await realpath(dirname(target)), target.split(sep).at(-1));
  assert.ok(normalized !== tree && !normalized.startsWith(tree + sep), "output and local install must be outside the source tree");
  return normalized;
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

async function accept(output, unpacked) {
  const profile = join(output, "profile");
  await mkdir(profile, {mode: 0o700});
  const server = await loopback();
  const chrome = new ChromeTest(profile, args.chrome);
  let id;
  const report = {backend: "no native host installed", cases: []};
  try {
    report.chrome = (await chrome.command("Browser.getVersion")).product;
    ({id} = await chrome.command("Extensions.loadUnpacked", {path: unpacked}));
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

    await verify("base", ["host_unavailable"], [2, 262144], popup, firstTraffic, "02-hit.png");
    const initial = await chrome.evaluate(popup.session, "chrome.permissions.getAll()");
    assert.deepEqual(initial.origins, ["http://127.0.0.1/*"]);
    await closePopup(chrome, popup);

    const settings = await startOptions(chrome, id);
    assert.equal(await chrome.evaluate(settings.session, "document.querySelector('input:checked').value"), "prompt");
    await chrome.evaluate(settings.session, "document.querySelector('input[value=continue]').click()", true);
    await until("saved continue action", () => chrome.evaluate(settings.session,
      "chrome.storage.local.get('settings').then(value=>value.settings.defaultAction==='continue')"));
    await chrome.capture(settings.session, join(output, "03-settings.png"));
    await chrome.command("Target.closeTarget", {targetId: settings.targetId});

    await scenario("middle", ["host_unavailable"], [2, 262144], "04-same-prefix.png");
    await scenario("miss", ["host_unavailable"], [2, 262144], "05-shallow-miss.png");
    await scenario("size", ["host_unavailable"], [2, 262144]);
    await scenario("short", ["host_unavailable"], undefined);
    await scenario("alias", ["host_unavailable"], [2, 262144], "06-source-alias.png");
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
    const responsive = await scenario("srcset", ["host_unavailable", "host_unavailable"], undefined, "07-srcset.png");
    assert.equal(responsive.filter(row => row.code === "host_unavailable").length, 2);
    assert.deepEqual(server.traffic.slice(srcset).filter(entry => entry.method === "HEAD").map(entry => entry.media).sort(), ["w-large", "x-large"]);
    await scenario("video", ["host_unavailable"], [2, server.videoBytes]);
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
    await scenario("dynamic", ["host_unavailable"], [2, 262144]);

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
    await verify("image source changed", ["host_unavailable"], [2, 262144], popup, beforeChange);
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
      await chrome.close(join(output, "chrome.log"));
    } finally {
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
  assert.ok(args.unpacked, "provide --unpacked");
  await accept(output, await outside(args.unpacked));
  console.log(join(output, "results.json"));
}

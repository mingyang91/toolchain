import assert from "node:assert/strict";
import {mkdir, readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {ChromeTest, until} from "./chrome-test.mjs";

const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

export async function exercise({chrome, id, output, service, media}) {
  const {library, page} = service;
  const {revision} = page;
  const log = [];
  const edge = (a, b) => page.groups.find((g) => (g.a === a && g.b === b) || (g.a === b && g.b === a));
  for (const file of ["unit", "equal-shot"]) {
    const direct = edge("twice", file);
    if (direct) {
      assert.equal(direct.accepted, false);
      assert.ok(!direct.ticket && !direct.eligible && !direct.frames?.length && !direct.segments?.length);
      if (direct.binding) {
        const check = service.call("check", {binding: direct.binding, revision});
        assert.ok(
          !check.accepted &&
            !check.ticket &&
            !check.eligible &&
            !check.frames?.length &&
            !check.manual?.a?.allowed &&
            !check.manual?.b?.allowed,
        );
      }
    }
    log.push({ambiguousFile: file, directEdge: Boolean(direct), preview: false, eligible: false});
  }
  function group(group, files) {
    const edges = page.groups
      .filter((g) => files.includes(g.a) && files.includes(g.b))
      .map(({binding, segments}) => ({binding, segments}));
    const members = files.map((file) => {
      const g = page.groups.find((x) => x.a === file || x.b === file);
      assert.ok(g, file);
      const left = g.a === file;
      const {size, width, height, duration_ms, codec, bitrate, fps} = left ? g.left : g.right;
      const token = left ? g.binding.ta : g.binding.tb;
      return {
        file,
        token,
        review_only: file === "protected",
        meta: {size, width, height, duration_ms, codec, bitrate, fps},
      };
    });
    return {v: 2, kind: "group", library, revision, group, members, edges};
  }
  const still = group("photo:1", ["archive-image", "paired-image", "third", "protected"]);
  const movie = group("movie:2", ["archive-video", "paired-video"]);
  const offset = group("part:3", ["archive-video", "excerpt"]);
  const header = {v: 2, kind: "review", library, revision, ready: page.complete && page.pending === 0, groups: 3};
  const raw = jsonl([header, still, movie, offset]);
  const snapshotFile = join(output, "review.jsonl");
  await writeFile(snapshotFile, raw);
  const url = `chrome-extension://${id}/review/index.html`;
  const open = async () => {
    const {session, targetId} = await chrome.page(url);
    const run = (expression) => chrome.evaluate(session, expression, true);
    await until("review page", () => run("typeof document.querySelector('#source')?.onchange==='function'"));
    const click = (id) => run(`document.querySelector('${id}').click()`);
    const select = (selector, value) =>
      run(
        `(()=>{const el=document.querySelector('${selector}'); el.value=${JSON.stringify(value)};el.dispatchEvent(new Event("change"));})()`,
      );
    const wait = (content) =>
      until(
        content,
        () => run(`document.querySelector("#status").textContent.includes(${JSON.stringify(content)})`),
        15000,
      );
    const upload = async (path) => {
      const {root} = await chrome.command("DOM.getDocument", {}, session);
      const {nodeId} = await chrome.command("DOM.querySelector", {nodeId: root.nodeId, selector: "#source"}, session);
      await chrome.command("DOM.setFileInputFiles", {nodeId, files: [path]}, session);
    };
    const frames = async () => {
      try {
        await until(
          "decoded JPEGs",
          () => run("[...document.images].filter(img=>img.naturalWidth>0).length===2"),
          13000,
        );
      } catch (e) {
        console.log(await run("document.body.innerText"));
        throw e;
      }
    };
    return {session, targetId, run, click, select, wait, upload, frames};
  };
  async function download(tab, name, fail = false) {
    const dir = join(output, name);
    await mkdir(dir);
    await chrome.command("Browser.setDownloadBehavior", {behavior: "allow", downloadPath: dir});
    await tab.click("#export");
    const path = join(dir, "local-review-decisions-v2.jsonl");
    if (fail) {
      await tab.wait("已停止");
      assert.equal(await tab.run("document.images.length"), 0);
      await assert.rejects(readFile(path), {code: "ENOENT"});
      return;
    }
    return until("download", () => readFile(path, "utf8"));
  }
  const t = await open();
  const {session, click, run, select, wait, frames, upload} = t;
  const viewport = (width, height) =>
    chrome.command("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor: 1, mobile: false}, session);
  const capture = (name) => chrome.capture(session, join(output, name + ".png"));
  const selectGroup = (g) => select("#groups", g.group);
  async function swap(name, count, offsetMs = 0) {
    await frames();
    const captions = async () => {
      const n = Number(await run("document.querySelector('[data-pair-count]').dataset.pairCount"));
      assert.ok(n >= count);
      const results = [];
      for (let i = 0; i < n; i++) {
        if (n > 1) await click(".compare-controls button:nth-child(" + (i + 1) + ")");
        await frames();
        results.push(await run("document.querySelector('figcaption').textContent"));
      }
      return results;
    };

    const before = await captions();
    const relation = () => run("document.querySelector('.relation').textContent");
    const direction = await relation();
    const details = await run("document.querySelector('.comparison-params').textContent");
    assert.doesNotMatch(details, /已取样字节/);
    if (name === "image") assert.doesNotMatch(details, /帧率|视频码率|时长/);
    else assert.match(details, /整件时长/);
    if (name === "offset") assert.match(direction, /侧包含/);
    assert.doesNotMatch(
      await run("document.querySelector('#pair').innerText"),
      / · (contains|contained|bytes|jpeg|full|partial)$/m,
    );

    const left = await run("document.images[0].src");
    await capture(name + "-forward");
    await click("#flip");
    await frames();
    const after = await captions();
    await capture(name + "-reverse");
    assert.equal(await run("document.images[1].src=== " + JSON.stringify(left)), true);
    assert.equal(before.length, after.length);
    if (count > 1)
      for (const [i, label] of before.entries()) {
        const [, a, b] = /^左 (\d+) ms · 右 (\d+) ms$/.exec(label);
        assert.equal(after[i], `左 ${b} ms · 右 ${a} ms`);
        assert.ok(Math.abs(Math.abs(a - b) - offsetMs) <= 100);
      }

    const reversed = await relation();
    if (name === "offset") {
      assert.notEqual(direction, reversed);
      await viewport(320, 640);
      await run("document.querySelector('#pair').focus()");
      const key = async (key, code) => {
        for (const type of ["keyDown", "keyUp"])
          await chrome.command(
            "Input.dispatchKeyEvent",
            {
              type,
              key,
              code: key,
              windowsVirtualKeyCode: code,
              ...(code === 13 && type === "keyDown" ? {text: "\r", unmodifiedText: "\r"} : {}),
            },
            session,
          );
      };
      await key("Tab", 9);
      assert.equal(await run("document.activeElement.id"), "flip");
      await key("Enter", 13);
      await until("keyboard flip", async () => (await relation()) === direction);
      await frames();
      assert.equal(await relation(), direction);
      await run("document.querySelector('.relation').scrollIntoView()");
      assert.ok(
        await run(
          "document.documentElement.scrollWidth<=innerWidth && [...document.querySelectorAll('.compare-frames img,figcaption')].every(n=>n.getBoundingClientRect().bottom<=innerHeight)",
        ),
      );
      assert.equal(await run("(document.body.innerText.match(/较小文件可能缺少内容/g)??[]).length"), 1);
      assert.ok(
        await run(
          "['all','defer'].every(id=>{const box=document.getElementById(id).getBoundingClientRect();return box.top>=0&&box.bottom<=innerHeight})",
        ),
      );
      await capture("offset-keyboard-narrow");
      await viewport(1200, 960);
    }
    log.push({name, before, after, direction, reversed, details});
  }
  try {
    await viewport(1200, 960);
    await upload(snapshotFile);
    await swap("image", 1);
    // Rapid selection moves a new group in front of pending real native replies.
    await selectGroup(offset);
    await selectGroup(movie);
    await selectGroup(still);
    await frames();
    await until("latest response only", () => run("document.querySelector('figcaption')?.textContent==='对应图片'"));
    assert.ok(await run("document.querySelector('.compare-frames h3').textContent.includes('archive-image')"));
    await click("#flip");
    await frames();
    log.push({staleDisplaySuppressed: true});
    await click("[data-manual]");
    await wait("整件大小相等");
    await viewport(320, 640);
    assert.ok(await run("document.documentElement.scrollWidth<=innerWidth"));
    await run("document.querySelector('.choices').scrollIntoView()");
    await capture("review-narrow");
    await viewport(1200, 960);
    assert.equal(await run("document.querySelector('[data-file=protected]').options[2].disabled"), true);
    for (const [i, value] of ["keep", "keep", "isolate", ""].entries()) {
      if (value) await select("[data-file=" + still.members[i].file + "]", value);
    }
    await click("#selected");
    await wait("已确认");
    const one = await download(t, "one");
    const first = JSON.parse(one);
    assert.deepEqual(first.keep_ids, ["archive-image", "paired-image"]);
    assert.deepEqual(first.quarantine_ids, ["third"]);
    assert.deepEqual(first.bindings, [edge("archive-image", "third").binding]);
    assert.equal(first.manual_reviews[0].size_preference, "equal");
    assert.equal(first.manual_reviews[0].a, still.edges[0].binding.a);
    assert.ok(first.manual_reviews[0].confirmed_at <= first.confirmed_at);
    assert.doesNotMatch(one, /ticket|jpeg:|path|meta|segments/);
    assert.deepEqual(
      first.members,
      still.members.map(({file, token}) => ({file, token})),
    );
    await selectGroup(movie);
    await swap("video", 2);
    await click("#all");
    await wait("已确认");
    await selectGroup(offset);
    assert.ok(
      offset.edges.length &&
        offset.edges.every((e) => ["partial", "contains", "contained"].includes(e.binding.relation)),
    );
    await swap("offset", 2, 6000);
    assert.equal(await run("!!document.querySelector('#selected')"), false);
    await click("#defer");
    await wait("已确认");
    const lines = await download(t, "first");
    assert.equal(await download(t, "second"), lines);
    const rows = lines.trim().split("\n").map(JSON.parse);
    assert.deepEqual(
      rows.map((r) => r.action),
      ["keep_selected", "keep_all", "defer"],
    );
    assert.deepEqual(rows[0], first);
    assert.deepEqual(rows[1].keep_ids, ["archive-video", "paired-video"]);
    assert.deepEqual(rows[2].keep_ids, []);
    assert.equal(new Set(rows.map((r) => r.decision_id)).size, 3);
    const again = await open();
    await again.upload(snapshotFile);
    await again.frames();
    assert.equal(await download(again, "reopened"), lines);
    const changed = join(media, "third.png");
    const previous = await readFile(changed),
      replacement = Buffer.from(previous);
    replacement[replacement.length - 1] ^= 1;
    try {
      await writeFile(changed, replacement);
      await download(again, "changed", true);
    } finally {
      await writeFile(changed, previous);
    }
    await again.click("#undo");
    await until("undone", () => again.run("document.querySelector('#progress').textContent.includes('2 / 3')"));
    assert.equal((await download(again, "undo")).includes(first.decision_id), false);
    await chrome.command("Target.closeTarget", {targetId: again.targetId});
    log.push({repeat: true, changedBlocked: true, undo: true});

    const reversible = group("jpeg:4", ["jpeg", "jxl"]);
    assert.equal(reversible.edges[0]?.binding.relation, "jpeg");
    const pairFile = join(output, "reversible.jsonl");
    await writeFile(pairFile, jsonl([{...header, groups: 1}, reversible]));
    await upload(pairFile);
    await frames();
    assert.ok(await run("document.body.innerText.includes('两侧均不可隔离')&&!document.querySelector('#selected')"));
    await click("#flip");
    await frames();
    assert.equal(await run("!!document.querySelector('#selected')"), false);
    await capture("reversible-read-only");

    const jpegCheck = service.call("check", {binding: reversible.edges[0].binding, revision});
    log.push({
      jpegBothReadOnly: true,
      reconstruction: jpegCheck.jpeg_reconstruction,
      bytes: jpegCheck.bytes,
      nativeAutomatic: jpegCheck.eligible,
      nativeA: jpegCheck.manual.a.allowed,
      nativeB: jpegCheck.manual.b.allowed,
    });
    assert.equal(jpegCheck.jpeg_reconstruction, true);
    assert.equal(jpegCheck.bytes, false);
    assert.deepEqual(
      [jpegCheck.eligible, jpegCheck.manual.a.allowed, jpegCheck.manual.b.allowed],
      [false, false, false],
    );

    const allShared = group("shared:5", ["shared", "alias", "independent"]);
    for (const file of ["shared", "alias"]) {
      const {binding} = edge(file, "independent");
      assert.equal(binding.relation, "bytes");
      const checked = service.call("check", {binding, revision});
      const [blocked, other] = binding.a === file ? ["a", "b"] : ["b", "a"];
      assert.equal(checked.eligible, false);
      assert.equal(checked.manual[blocked].reason, "shared_file");
      assert.equal(checked.manual[blocked].allowed, false);
      assert.equal(checked.manual[other].allowed, true);
      log.push({file, duplicateRegistration: true, reason: checked.manual[blocked].reason});
    }
    const sharedFile = join(output, "shared.jsonl");
    await writeFile(sharedFile, jsonl([{...header, groups: 1}, allShared]));
    await upload(sharedFile);
    await frames();
    const disabled = () => run("[...document.querySelectorAll('.choice select')].map(n=>n.options[2].disabled)");
    assert.deepEqual(await disabled(), [true, true, false]);
    await run("document.querySelector('.choices').scrollIntoView()");
    await capture("shared-read-only");
    log.push({fullGroupSharedDisabled: await disabled()});
    const missingFile = join(output, "missing-member.jsonl");
    await writeFile(missingFile, jsonl([{...header, groups: 1}, group("missing:6", ["shared", "independent"])]));
    await upload(missingFile);
    await wait("不可核验");
    assert.deepEqual(await disabled(), [true, true]);
    assert.ok(
      await run(
        "!document.images.length&&document.querySelector('#selected').disabled&&document.querySelector('#export').disabled",
      ),
    );
    log.push({incompleteGroupBlocked: true});
    const bad = join(output, "bad.jsonl");
    await writeFile(bad, jsonl([header, still]));
    await upload(bad);
    await wait("无效");
    assert.ok(await run("!document.images.length&&document.querySelector('#export').disabled"));
    for (const field of ["revision", "library", "proof", "ta", "direction"]) {
      const invalid = structuredClone(still),
        b = invalid.edges[0].binding;
      const h = {...header, groups: 1};
      if (field === "revision") h.revision = invalid.revision = "stale";
      if (field === "library") {
        h.library = invalid.library = "wrong";
        for (const e of invalid.edges) e.binding.library = h.library;
      }
      if (field === "proof") b.proof = "wrong";
      if (field === "ta") b.ta = "wrong";
      if (field === "direction") {
        [b.a, b.b] = [b.b, b.a];
        [b.ta, b.tb] = [b.tb, b.ta];
      }
      await writeFile(bad, jsonl([h, invalid]));
      await run("document.querySelector('#status').textContent=''");
      await upload(bad);
      await until("bad " + field, () =>
        run(
          "/失效|无效|不可核验/.test(document.querySelector('#status').textContent)&&!document.images.length&&document.querySelector('#export').disabled",
        ),
      );
      assert.ok(await run("[...document.querySelectorAll('.choice select')].every(n=>n.options[2].disabled)"));
      log.push({rejected: field});
    }
  } finally {
    await writeFile(join(output, "review-results.json"), JSON.stringify(log, null, 2));
  }
}

import assert from "node:assert/strict";
import {copyFile, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {until} from "./chrome-test.mjs";

// Only the independent test harness authorizes synthetic files. The extension
// receives the same short references as an ordinary user.
export async function checkPreflight({chrome, id, service, output, inbox, baseline = false}) {
  const {session, targetId} = await chrome.page("chrome-extension://" + id + "/review/index.html");
  const run = (expr) => chrome.evaluate(session, expr, true);
  const click = (selector) => run("document.querySelector(" + JSON.stringify(selector) + ").click()");
  const text = () => run("document.getElementById('inspect-pane').innerText");
  const wait = (pattern) => until("inspection " + pattern, async () => pattern.test(await text()), 30000);
  const log = [];
  const initial = service.call("status");
  const events = () => service.call("events", {after: 0}).events.length;
  const before = events();
  const offer = (rel) => service.call("offer", {root: "inbox", rel, materialized: true, reviewed: true});
  const present = async (rel) => {
    const row = offer(rel);
    await click("#read-offers");
    await wait(/检查此件/);
    const visible = await text();
    assert.ok(visible.includes(rel) && !visible.includes(row.ref) && !visible.includes("hidden.png"));
    return row;
  };
  const check = (rel) =>
    run(
      "[...document.querySelectorAll('#inspect-content button')].find(b=>b.parentElement.innerText.includes(" +
        JSON.stringify(rel) +
        ")).click()",
    );
  try {
    await until("local inspection", () => run("typeof document.querySelector('#inspect-mode')?.onclick==='function'"));
    const persisted = await run("JSON.stringify(localStorage)");
    // Observe the real port's replies without replacing a request or response.
    await run(`(() => {
      const connect = chrome.runtime.connectNative.bind(chrome.runtime);
      chrome.runtime.connectNative = name => {
        const port = connect(name);
        port.onMessage.addListener(r => {
          if (r.ok && r.result.hits) globalThis.observedInspection=r.result;
          if (!r.ok) globalThis.observedFailure=r.error;
        });
        return port;
      };
    })()`);
    await click("#inspect-mode");
    await click("#read-offers");
    await wait(/没有待查文件/);
    assert.equal(await run("document.querySelectorAll('#inspect-content button').length"), 0);
    for (const [rel, expected] of [
      ["distinct.png", /本次未找到匹配/],
      ["duplicate.jpg", /整件字节一致/],
      ["part.mp4", /待查件是库内文件的片段，整件未知/],
      ["black.mp4", /没有可比画面/],
    ]) {
      await present(rel);
      await run("delete globalThis.observedInspection");
      await check(rel);
      await until("result", () => run("!document.querySelector('#read-offers').disabled"), 120000);
      const result = await text();
      const reply = await run("globalThis.observedInspection");
      log.push({rel, result, reply});
      await chrome.capture(session, join(output, "inspect-" + rel + ".png"));
      assert.ok(reply, result);
      if (rel === "distinct.png") {
        assert.equal(reply.status, "no_match");
        assert.ok(reply.hits.length > 0 && reply.hits.every((h) => h.accepted === false));
        if (baseline) {
          assert.match(result, /证据不足/);
          return;
        }
        assert.match(result, /可查范围/);
        assert.doesNotMatch(result, /证据不足|没有重复/);
      }
      assert.match(result, expected);
      if (rel === "part.mp4") assert.match(result, /待查件 .* → 库内 /);
      assert.ok(await run("!document.querySelector('#inspect-content img,#inspect-content button,#inspect-pane a')"));
      await click("#read-offers");
      await wait(/没有待查文件/);
    }
    await present("changed.jpg");
    await copyFile(join(inbox, "hidden.png"), join(inbox, "changed.jpg"));
    await check("changed.jpg");
    await wait(/失效|不可核验|未允许/);
    assert.ok(!(await text()).includes("changed.jpg"));
    log.push({changedReply: await run("globalThis.observedFailure")});
    await present("switch.mp4");
    await check("switch.mp4");
    await click("#review-mode");
    await until("inspection cleared", () =>
      run(
        "document.querySelector('#inspect-pane').hidden&&!document.querySelector('#inspect-content').childElementCount",
      ),
    );
    assert.equal(await run("JSON.stringify(localStorage)"), persisted);
    assert.equal(events(), before);
    assert.equal(service.call("status").files, initial.files);
    assert.equal(service.call("groups", {after: 0}).revision, service.page.revision);
    log.push({
      unlistedHidden: true,
      changedBlocked: true,
      switchCleared: true,
      noSavedResults: true,
      unchangedEvents: true,
      initialEvents: before,
      finalEvents: events(),
      initialFiles: initial.files,
      finalFiles: service.call("status").files,
    });
  } finally {
    await writeFile(join(output, "preflight-results.json"), JSON.stringify(log, null, 2));
    await chrome.command("Target.closeTarget", {targetId});
  }
}

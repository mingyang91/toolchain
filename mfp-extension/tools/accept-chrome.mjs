import assert from "node:assert/strict";
import {mkdir, writeFile} from "node:fs/promises";
import {join, resolve} from "node:path";
import {parseArgs} from "node:util";
import {ChromeTest, until} from "./chrome-test.mjs";
const {values: args} = parseArgs({options: {output: {type: "string"}, unpacked: {type: "string"}}});
const output = resolve(args.output),
  profile = join(output, "profile");
await mkdir(output, {mode: 0o700});
await mkdir(profile, {mode: 0o700});
const chrome = new ChromeTest(profile);
try {
  const {id} = await chrome.command("Extensions.loadUnpacked", {path: resolve(args.unpacked)});
  const offline = await chrome.page("chrome-extension://" + id + "/review/index.html");
  const run = (expr) => chrome.evaluate(offline.session, expr, true);
  await until("offline review", () => run("typeof document.querySelector('#source')?.onchange==='function'"));
  const common = {v: 2, library: "offline", revision: "library-1"};
  const binding = {library: common.library, a: "A", b: "B", ta: "ta", tb: "tb", relation: "bytes", proof: "offline"};
  const review = [
    {...common, kind: "review", ready: true, groups: 1},
    {
      ...common,
      kind: "group",
      group: "offline:1",
      members: [
        {file: "A", token: "ta", review_only: false},
        {file: "B", token: "tb", review_only: false},
      ],
      edges: [{binding, segments: []}],
    },
  ];
  const local = join(output, "offline.jsonl");
  await writeFile(local, review.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const {root} = await chrome.command("DOM.getDocument", {}, offline.session);
  const {nodeId} = await chrome.command(
    "DOM.querySelector",
    {nodeId: root.nodeId, selector: "#source"},
    offline.session,
  );
  await chrome.command("DOM.setFileInputFiles", {nodeId, files: [local]}, offline.session);
  await until("offline stays read-only", () => run("document.querySelector('#status').textContent.includes('失效')"));
  assert.ok(
    await run(
      "!document.images.length&&document.querySelector('#selected').disabled&&[...document.querySelectorAll('.choices select')].every(n=>n.options[2].disabled)",
    ),
  );
  await chrome.capture(offline.session, join(output, "review-offline.png"));
  await run("document.querySelector('#defer').click()");
  await until("offline defer", () => run("document.querySelector('#progress').textContent.includes('1 / 1')"));
  await run("document.querySelector('#inspect-mode').click();document.querySelector('#read-offers').click()");
  await until("no host, no conclusion", () =>
    run("document.querySelector('#inspect-status').textContent.includes('连接中断')"),
  );
  assert.ok(
    await run(
      "!document.querySelector('#inspect-content').childElementCount&&!document.body.innerText.includes('未找到匹配')",
    ),
  );
  await chrome.capture(offline.session, join(output, "missing-inspection.png"));
  await writeFile(join(output, "results.json"), JSON.stringify({offlineReview: true, passed: true}));
} finally {
  await chrome.close(join(output, "chrome.log"));
}

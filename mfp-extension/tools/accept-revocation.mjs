import assert from "node:assert/strict";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {until} from "./chrome-test.mjs";

// Exercise protocol boundaries separately from the UI. No reference or ticket leaves the extension.
export async function boundaries({chrome, id, service, output}) {
  const {session, targetId} = await chrome.page("chrome-extension://" + id + "/review/index.html");
  const evaluate = (expr) => chrome.evaluate(session, expr, true);
  const getPair = (other) =>
    service.page.groups.find((e) => [e.a, e.b].sort().join() === "archive-image," + other).binding;
  const binding = getPair("paired-image");
  const revision = service.page.revision;
  const log = {};
  const offer = () => service.call("offer", {root: "inbox", rel: "duplicate.jpg", materialized: true, reviewed: true});
  try {
    await until("review scripts", () => evaluate("typeof document.querySelector('#source')?.onchange==='function'"));
    await evaluate(`(()=>{
      const connect=()=>{
        const port=chrome.runtime.connectNative('org.local.mfp');
        const tasks=new Map();
        port.onMessage.addListener(row=>{tasks.get(row.id)?.(row);tasks.delete(row.id)});
        port.onDisconnect.addListener(()=>{for(const done of tasks.values())done({error:"disconnected"});tasks.clear()});
        return (op,params={})=>new Promise(done=>{
          const id=crypto.randomUUID();
          tasks.set(id,done);port.postMessage({v:2,id,op,...params});
        });
      };
      globalThis.primary=connect();globalThis.other=connect();
    })()`);
    offer();
    log.boundaries = await evaluate(`(async()=>{
      const refCheck=(r)=>r.ok?"accepted":r.error;
      const {result:{revision,items}}=await (async()=>{await primary('hello');await other('hello');return await primary('offers')})();
      const ref=items.find(i=>i.label==="duplicate.jpg").ref;
      const unlisted=refCheck(await other("preflight",{revision,ref}));
      const first=refCheck(await primary("preflight",{revision,ref}));
      const replay=refCheck(await primary("preflight",{revision,ref}));
      return {unlisted,first,replay};
    })()`);
    assert.deepEqual(log.boundaries, {unlisted: "expired", first: "accepted", replay: "expired"});
    log.restoredBytes = await evaluate(
      `(async()=>{const r=await primary("check",{revision:${JSON.stringify(revision)},binding:${JSON.stringify(getPair("third"))}});return {error:r.error,clear:r.clear,valid:r.result?.valid}})()`,
    );
    log.preview = await evaluate(`(async()=>{
      const revision=${JSON.stringify(revision)},binding=${JSON.stringify(binding)};
      const checked=await primary("check",{binding,revision});
      if(!checked.ok)return {error:checked.error,clear:checked.clear};
      const {ticket}=checked.result;
      const args={ticket,frame:0,side:"a",revision};
      const before=await primary("preview",args);
      const revoked=await primary("revoke");
      const after=await primary("preview",args);
      return {before:!!before.result?.jpeg,revoked:revoked.ok,after:after.error,clear:after.clear};
    })()`);
    assert.equal(log.preview.before, true);
    assert.equal(log.preview.revoked, true);
    assert.ok(log.preview.after && log.preview.clear);
    // Advance the synthetic catalog only after the no-write and download checks.
    service.call("put", {
      root: "library",
      tx: "advance",
      file: "advance",
      rel: "advance.png",
      expect: null,
      materialized: true,
      class: "local",
      eligible: false,
    });
    log.oldGeneration = await evaluate(`(async()=>{
      const r=await other("check",{revision:${JSON.stringify(revision)},binding:${JSON.stringify(binding)}});
      return {error:r.error,clear:r.clear};
    })()`);
    assert.deepEqual(log.oldGeneration, {error: "stale", clear: true});
  } finally {
    await writeFile(join(output, "boundaries.json"), JSON.stringify(log, null, 2));
    await chrome.command("Target.closeTarget", {targetId});
  }
}

export async function smaller({chrome, id, service, output}) {
  const {session, targetId} = await chrome.page("chrome-extension://" + id + "/review/index.html");
  const run = (expr) => chrome.evaluate(session, expr, true);
  const {page, library} = service;
  const direct = page.groups.find((e) => [e.a, e.b].sort().join() === "archive-video,excerpt");
  const {binding, segments} = direct;
  const common = {v: 2, library, revision: page.revision};
  const group = {
    ...common,
    kind: "group",
    group: "smaller:1",
    members: ["a", "b"].map((side) => ({file: binding[side], token: binding["t" + side], review_only: true})),
    edges: [{binding, segments}],
  };
  const path = join(output, "manual.jsonl");
  await writeFile(
    path,
    [{...common, kind: "review", ready: true, groups: 1}, group].map((x) => JSON.stringify(x)).join("\n") + "\n",
  );
  try {
    await until("review ready", () => run("typeof document.querySelector('#source')?.onchange==='function'"));
    const {root} = await chrome.command("DOM.getDocument", {}, session);
    const {nodeId} = await chrome.command("DOM.querySelector", {nodeId: root.nodeId, selector: "#source"}, session);
    await chrome.command("DOM.setFileInputFiles", {nodeId, files: [path]}, session);
    const ready = () =>
      until("paired images", () => run("document.images.length===2&&[...document.images].every(x=>x.naturalWidth>0)"));
    await ready();
    const texts = [];
    for (let i = 0; i < 2; i++) {
      if (i) {
        await run("document.querySelector('#flip').click()");
        await ready();
      }
      await run("document.querySelector('[data-manual]').click()");
      await until("smaller", () => run("document.querySelector('#status').textContent.includes('excerpt 较小')"));
      texts.push(
        await run(
          "[document.querySelector('figcaption').textContent,document.querySelector('#status').textContent,!!document.querySelector('#selected')]",
        ),
      );
      assert.equal(texts.at(-1)[2], false);
    }
    await chrome.capture(session, join(output, "smaller.png"));
    await writeFile(join(output, "manual-result.json"), JSON.stringify(texts));
  } finally {
    await chrome.command("Target.closeTarget", {targetId});
  }
}

// Optional wall-clock expiry, entirely independent of browser or service clock manipulation.
export async function expiry({chrome, id, service, output}) {
  const {session, targetId} = await chrome.page("chrome-extension://" + id + "/review/index.html");
  const run = (expr) => chrome.evaluate(session, expr, true);
  try {
    const events = () => service.call("events", {after: 0}).events.length;
    const before = events();
    const {expires_ms} = service.call("offer", {
      root: "inbox",
      rel: "duplicate.jpg",
      materialized: true,
      reviewed: true,
    });
    await until("inspection ready", () => run("typeof document.querySelector('#inspect-mode')?.onclick==='function'"));
    await run("document.querySelector('#inspect-mode').click();document.querySelector('#read-offers').click()");
    await until("live offer", () =>
      run("document.querySelector('#inspect-content').innerText.includes('duplicate.jpg')"),
    );
    const listed = await run(`(async()=>{
      const p=chrome.runtime.connectNative("org.local.mfp");
      const call=(op,body={})=>new Promise(resolve=>{
        const id=crypto.randomUUID();
        function handle(r){if(r.id===id){p.onMessage.removeListener(handle);resolve(r)}}
        p.onMessage.addListener(handle);p.postMessage({id,v:2,op,...body});
      });
      await call('hello');
      const {result:{items,revision}}=await call('offers');
      const ref=items.find(i=>i.label==='duplicate.jpg').ref;
      globalThis.expiredCheck=async()=>{
        const r=await call("preflight",{ref,revision});
        p.disconnect();
        return {error:r.error,clear:r.clear}
      };
      return !!ref;
    })()`);
    assert.ok(listed);
    const started = Date.now();
    await writeFile(join(output, "wait.json"), JSON.stringify({started, expires_ms}));
    await new Promise((done) => setTimeout(done, Math.max(0, expires_ms - Date.now() + 800)));
    const reply = await run("globalThis.expiredCheck()");
    const cleared = await run(
      "!document.querySelector('#inspect-content').childElementCount&&document.querySelector('#inspect-status').innerText.includes('失效')",
    );
    const after = events();
    await writeFile(
      join(output, "expiry.json"),
      JSON.stringify({started, expires_ms, finished: Date.now(), reply, cleared, before, after}, null, 2),
    );
    assert.deepEqual(reply, {error: "expired", clear: true});
    assert.equal(cleared, true);
    assert.equal(after, before);
    await chrome.capture(session, join(output, "expired.png"));
  } finally {
    await chrome.command("Target.closeTarget", {targetId});
  }
}

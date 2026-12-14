import assert from "node:assert/strict";
import {test} from "node:test";
import {join} from "node:path";
import {readFileSync, readdirSync} from "node:fs";

const build = process.env.MFP_UNPACKED;
const {Link} = await import(join(build, "native.js"));
const read = (file) => readFileSync(join(build, file), "utf8");

test("review is the only page, without origin grants, background code or network access", () => {
  const manifest = JSON.parse(read("manifest.json"));
  assert.deepEqual(manifest.permissions, ["nativeMessaging"]);
  assert.equal(manifest.incognito, "not_allowed");
  assert.deepEqual(manifest.options_ui, {page: "review/index.html", open_in_tab: true});
  assert.deepEqual(manifest.content_security_policy, {
    extension_pages:
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
  });
  const files = readdirSync(build, {recursive: true, withFileTypes: true})
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(build.length + 1))
    .sort();
  assert.deepEqual(files, [
    "attention.js",
    "choose.js",
    "comparison-ui.js",
    "comparison.css",
    "manifest.json",
    "manual-review.js",
    "native.js",
    "preflight-ui.js",
    "preflight.js",
    "review-format.js",
    "review-media.js",
    "review.js",
    "review/index.html",
    "review/review.css",
    "ui.css",
  ]);
  const code = files.map(read).join("\n");
  assert.doesNotMatch(
    code,
    /https?:|\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b|chrome\.(?!runtime\.(?:connectNative|lastError))/,
  );
  assert.equal(code.match(/chrome\.runtime\.connectNative\(/g).length, 2);
});

const revision = "v/2:3+=/表";
const binding = {library: "L", a: "A", b: "B", ta: "TA", tb: "TB", relation: "bytes", proof: "P"};
const hello = {ready: true, protocol: 2, max_frame: 524288};

function connection(t, ack = hello) {
  const sent = [];
  let receive,
    disconnected,
    cleared = 0;
  const port = {
    onMessage: {addListener: (f) => (receive = f)},
    onDisconnect: {addListener: (f) => (disconnected = f)},
    postMessage(request) {
      sent.push(structuredClone(request));
      queueMicrotask(() => receive({v: 2, id: request.id, ok: true, result: request.op === "hello" ? ack : {}}));
    },
    disconnect() {},
  };
  globalThis.chrome = {
    runtime: {
      connectNative(name) {
        assert.equal(name, "org.local.mfp");
        return port;
      },
    },
  };
  const link = new Link(() => cleared++);
  t.after(() => {
    link.close();
    delete globalThis.chrome;
  });
  return {sent, link, drop: () => disconnected(), cleared: () => cleared};
}

test("actual port envelopes match only the local protocol, preserving opaque revision", async (t) => {
  const {sent, link, drop, cleared} = connection(t);
  const allowed = [
    ["groups", {after: 0, revision}],
    ["members", {after: 3, revision}],
    ["check", {binding, revision}],
    ["preview", {ticket: "short", frame: 1, side: "a", revision}],
  ];
  for (const [op, fields] of allowed) await link.call(op, fields);
  assert.deepEqual(
    sent.map(({id, timeout_ms, ...r}) => {
      assert.ok(id && timeout_ms > 0);
      return r;
    }),
    [{op: "hello", v: 2}, ...allowed.map(([op, f]) => ({v: 2, op, ...f}))],
  );
  assert.equal(new Set(sent.map((r) => r.id)).size, sent.length);
  drop();
  assert.equal(cleared(), 1);
});

test("unknown operations, extra fields and invalid sides cannot reach the port", async (t) => {
  const {sent, link} = connection(t);
  for (const [op, fields] of [
    ["other", {revision}],
    ["groups", {after: 0, revision, path: "x"}],
    ["members", {after: -1, revision}],
    ["check", {binding, revision, ticket: "x"}],
    ["check", {binding: {...binding, path: "x"}, revision}],
    ["preview", {ticket: "x", frame: 0, side: "c", revision}],
    ["preview", {ticket: "x", frame: 0, side: "a", revision, extra: 1}],
  ])
    await assert.rejects(link.call(op, fields), /protocol_error/);
  assert.deepEqual(sent, []);
});

for (const change of [{protocol: 1}, {ready: false}, {max_frame: 524289}]) {
  test("incompatible handshake blocks review " + Object.keys(change)[0], async (t) => {
    const {link, sent, cleared} = connection(t, {...hello, ...change});
    await assert.rejects(link.call("check", {binding, revision}), /protocol_error/);
    assert.deepEqual(
      sent.map((r) => r.op),
      ["hello"],
    );
    assert.ok(cleared() > 0);
  });
}

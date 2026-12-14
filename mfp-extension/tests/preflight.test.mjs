import assert from "node:assert/strict";
import {test} from "node:test";
import {join} from "node:path";
const {Inspection, offers, verdict} = await import(join(process.env.MFP_UNPACKED, "preflight.js"));
const {Link} = await import(join(process.env.MFP_UNPACKED, "native.js"));
const library = "L",
  revision = "L-0";
const item = (patch = {}) => ({
  label: "a.jpg",
  ref: "short-reference",
  expires_ms: Date.now() + 899000,
  size: 1234,
  ...patch,
});
const list = (...items) => ({library, revision, items});
const hit = {
  b: "stored-id",
  state: "ready",
  identity: "same",
  accepted: true,
  relation: "bytes",
  eligible: false,
  bytes: true,
  sampled: false,
  segments: [],
  audio: [],
  gaps: [],
  gaps_r: [],
  routes: {pdq: "searched"},
};
const result = (...hits) => ({library, revision, status: "matched", identity: "same", hits});
const empty = {library, revision, status: "no_match", identity: "unknown", hits: []};
const clip = {
  ...hit,
  identity: "unknown",
  relation: "contained",
  bytes: false,
  segments: [{q: [0, 5000], r: [2000, 7000]}],
  gaps_r: [
    [0, 2000],
    [7000, 8000],
  ],
};

test("offers are bounded, unexpired and display only a basename, never a root or path", () => {
  const now = Date.now(),
    entry = item({expires_ms: now + 900000});
  assert.deepEqual(offers(list(entry), now), [entry]);
  assert.deepEqual(offers(list()), []);
  for (const patch of [
    {path: "x"},
    {label: "a/b"},
    {label: "a\\b"},
    {label: ".."},
    {label: "a\u202e"},
    {ref: ""},
    {size: -1},
    {expires_ms: now},
    {expires_ms: now + 900001},
  ])
    assert.throws(() => offers(list({...entry, ...patch}), now));
  assert.throws(() => offers(list(entry, entry), now));
  const max = Array.from({length: 32}, (_, i) => item({ref: String(i)}));
  assert.equal(offers(list(...max)).length, 32);
  assert.throws(() => offers(list(...max, item())));
});

test("JPEG bytes and containment stay distinct, ranked and read-only with original gaps", () => {
  const {results} = verdict(result(hit, clip), library, revision);
  assert.equal(results[0].title, "整件字节一致");
  assert.match(results[1].title, /待查件是库内文件的片段.*整件未知/);
  assert.deepEqual(results[1].notes.slice(0, 2), [
    "待查件 0–5000 ms → 库内 2000–7000 ms",
    "库内未覆盖 0–2000 ms、7000–8000 ms",
  ]);
  for (const extra of [
    {binding: {}},
    {ticket: "x"},
    {frames: []},
    {eligible: true},
    {manual: {}},
    {files: []},
    {b: "root/path"},
    {gaps: [[5, 1]]},
  ])
    assert.throws(() => verdict(result({...hit, ...extra}), library, revision));
  assert.throws(() => verdict(result(hit), "other", revision), /stale/);
  assert.throws(() => verdict(result(hit), library, "other"), /stale/);
});

test("empty library, absent visuals, still, audio, ambiguous and pending results remain conservative", () => {
  assert.match(verdict(empty, library, revision).summary, /未找到匹配.*本机库/);
  const r = verdict(
    {...empty, status: "no_visual", hits: [{...hit, accepted: false, relation: "unknown", audio: [{accepted: true}]}]},
    library,
    revision,
  );
  assert.match(r.summary, /没有可比画面/);
  assert.match(r.results[0].notes[0], /音频候选/);
  for (const patch of [
    {still: {}},
    {ambiguous: [{}]},
    {sampled: true},
    {state: "pending"},
    {gaps: [[0, 10]]},
    {accepted: false},
    {identity: "unknown"},
  ]) {
    const row = verdict(result({...hit, ...patch}), library, revision).results[0];
    assert.match(row.title, /未知/);
    assert.doesNotMatch(JSON.stringify(row), /字节一致|→/);
  }
});

function setup(t, fn) {
  let state, drop;
  const sent = [];
  globalThis.chrome = {
    runtime: {
      connectNative() {
        let receive;
        return {
          disconnect() {},
          onDisconnect: {addListener: (f) => (drop = f)},
          onMessage: {addListener: (f) => (receive = f)},
          postMessage(x) {
            sent.push(x);
            const reply = (r) => receive({v: 2, id: x.id, ...r});
            if (x.op === "hello")
              return queueMicrotask(() => reply({ok: true, result: {ready: true, max_frame: 524288, protocol: 2}}));
            fn(x, reply);
          },
        };
      },
    },
  };
  const session = new Inspection((s) => (state = s));
  t.after(() => {
    session.clear();
    delete globalThis.chrome;
  });
  return {session, sent, view: () => state, drop: () => drop()};
}

test("explicit read then selection uses no bytes or paths, enforces one connection and one claim", async (t) => {
  const file = item();
  const {session, sent, view, drop} = setup(t, (x, reply) =>
    reply({ok: true, result: x.op === "offers" ? list(file, item({ref: "other"})) : result(hit)}),
  );
  assert.equal(sent.length, 0);
  await session.read();
  assert.equal(view().items.length, 2);
  assert.ok(!JSON.stringify(view()).includes(file.ref));
  assert.deepEqual(
    sent.map((x) => x.op),
    ["hello", "offers"],
  );
  assert.deepEqual(Object.keys(sent[1]).sort(), ["id", "op", "timeout_ms", "v"]);
  const start = Date.now();
  await session.inspect(0);
  const q = sent[2];
  assert.deepEqual(Object.keys(q).sort(), ["id", "op", "ref", "revision", "timeout_ms", "v"]);
  assert.ok(q.timeout_ms > 120000 && q.timeout_ms <= file.expires_ms - start);
  assert.equal(q.ref, file.ref);
  assert.equal(q.revision, revision);
  assert.equal(view().result.results[0].title, "整件字节一致");
  drop();
  assert.equal(view().result, undefined);
  await session.inspect(0);
  assert.equal(sent.length, 3);

  const link = new Link(() => {});
  t.after(() => link.close());
  const run = (ref, extra = {}) => link.call("preflight", {ref, revision, ...extra});
  await assert.rejects(run(file.ref), /expired/);
  await link.call("offers", {});
  await assert.rejects(run("unknown"), /expired/);
  await assert.rejects(run(file.ref, {path: "out"}), /protocol_error/);
  await assert.rejects(run(file.ref, {bytes: []}), /protocol_error/);
  await assert.rejects(run("other", {revision: "v1"}), /stale/);
  await run(file.ref);
  await assert.rejects(run(file.ref), /expired/);
  assert.equal(sent.filter((x) => x.op === "preflight").length, 2);
});

test("empty or expired list cannot launch a check", async (t) => {
  let files = list();
  const {session, view, sent} = setup(t, (_, reply) => reply({ok: true, result: files}));
  await session.read();
  assert.match(view().message, /没有待查文件.*本机媒体工具/);
  files = list(item({expires_ms: Date.now() - 1}));
  await session.read();
  assert.match(view().message, /失效/);
  await session.inspect(0);
  assert.equal(
    sent.some((x) => x.op === "preflight"),
    false,
  );
});

for (const error of ["expired", "denied", "stale", "timeout"]) {
  test("failure clears name, list and conclusion: " + error, async (t) => {
    const {session, view} = setup(t, (x, reply) =>
      reply(x.op === "offers" ? {ok: true, result: list(item())} : {ok: false, error, clear: true}),
    );
    await session.read();
    await session.inspect(0);
    assert.deepEqual(Object.keys(view()), ["message"]);
    assert.doesNotMatch(view().message, /未找到匹配|已收录|没有匹配/);
    assert.match(view().message, /本机媒体工具/);
  });
}

test("leaving during an inspection discards delayed replies without a saved result", async (t) => {
  let pending;
  const {session, view} = setup(t, (x, reply) => {
    if (x.op === "offers") reply({ok: true, result: list(item())});
    else pending = reply;
  });
  await session.read();
  const inspecting = session.inspect(0);
  assert.ok(view().busy && pending);
  session.clear();
  pending({ok: true, result: result(hit)});
  await inspecting;
  assert.deepEqual(Object.keys(view()), ["message"]);
});

test("a completed visual miss can include unaccepted diagnostics and separate audio evidence", () => {
  const weak = {
    ...clip,
    accepted: false,
    relation: "unknown",
    segments: [],
    routes: {pdq: "searched", sscd: "searched"},
  };
  const check = (changes = {}, overrides = {}) =>
    verdict({...empty, hits: [{...weak, ...changes}], ...overrides}, library, revision);
  const miss = check();
  assert.match(miss.summary, /本次未找到匹配.*可查范围/);
  assert.equal(miss.results.length, 0);
  const audio = check({relation: "audio_only", audio: [{accepted: true}]});
  assert.match(audio.summary, /本次未找到匹配/);
  assert.match(audio.results[0].notes[0], /音频候选/);
  for (const patch of [
    {accepted: true},
    {identity: "same"},
    {state: "pending"},
    {state: "unmaterialized"},
    {sampled: true},
    {still: {q: [[0, 1]]}},
    {ambiguous: [{}]},
    {bytes: true},
    {jpeg_reconstruction: true},
    {relation: "full"},
    {routes: {pdq: "searched", sscd: "unavailable"}},
    {routes: {audio: "searched"}},
    {routes: null},
  ])
    assert.doesNotMatch(check(patch).summary, /未找到匹配|没有重复/);
  for (const status of ["insufficient", "no_visual", "matched"])
    assert.doesNotMatch(check({}, {status}).summary, /未找到匹配/);
  assert.doesNotMatch(check({}, {identity: "same"}).summary, /未找到匹配/);
  assert.throws(() => verdict(empty, "wrong", revision), /stale/);
  assert.throws(() => verdict(empty, library, "wrong"), /stale/);
});

test("missing library or stale verification cannot establish a negative conclusion", () => {
  for (const library of [null, "", " "]) assert.throws(() => verdict({...empty, library}, library, revision));
  for (const revision of [null, "", " "]) assert.throws(() => verdict({...empty, revision}, library, revision));
  for (const status of ["integrity", "changed", "stale", "pending", "failed"])
    assert.throws(() => verdict({...empty, status}, library, revision));
});

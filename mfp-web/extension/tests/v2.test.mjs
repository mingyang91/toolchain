import assert from "node:assert/strict";
import {test} from "node:test";
import {join} from "node:path";
const built = (name) => import(join(process.env.MFP_UNPACKED, name + ".js"));
const {readReview, paths, validateDecision, checkedEdge, authorize} = await built("review-format");
const {manual, frameLabel, compare} = await built("review-media");
const {wireBytes, isVerdict} = await built("native");

const common = {v: 2, library: "L", revision: "v/2:3+=/表"};
const header = {...common, kind: "review", ready: true, groups: 1};
const members = ["a", "b", "c"].map((file) => ({file, token: "t" + file, review_only: false}));
const edge = (a, b, relation = "full") => ({
  binding: {library: "L", a, b, ta: "t" + a, tb: "t" + b, relation, proof: a + b},
  segments: [{q: [0, 2000], r: [0, 2000], orientation: 0, scale: 1}],
});
const group = {...common, kind: "group", group: "test:1", members, edges: [edge("a", "b"), edge("b", "c")]};
const json = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

test("review rejects truncation, duplicate keys, duplicate IDs, mixed generation and invalid spans", () => {
  assert.equal(readReview(json(header, group)).groups[0].group, "test:1");
  assert.throws(() => readReview(json(header)));
  assert.throws(() => readReview(json(header, group).replace('"v":2', '"\\u0076":1,"v":2')));
  assert.throws(() => readReview(json({...header, groups: 2}, group, group)));
  for (const changes of [
    {revision: "old"},
    {library: "other"},
    {members: [...members, members[0]]},
    {edges: [...group.edges, group.edges[0]]},
    {members: members.map((x) => ({...x, token: "wrong"}))},
    {members: members.map((x) => ({...x, path: "private"}))},
    {edges: [{...group.edges[0], segments: [{...group.edges[0].segments[0], q: [1, 0]}]}]},
  ]) {
    assert.throws(() => readReview(json(header, {...group, ...changes})));
  }
});
test("only selected targets directly bound to a retained member may proceed", () => {
  const choice = {keep: ["a"], isolate: ["c"]};
  assert.throws(() => paths(group, choice));
  const valid = {keep: ["a", "b"], isolate: ["c"]};
  assert.deepEqual(paths(group, valid), [{edge: group.edges[1], side: "b"}]);
  assert.deepEqual(paths(group, {keep: ["b"], isolate: ["a"]}), [{edge: group.edges[0], side: "a"}]);
  assert.throws(() => paths(group, {keep: ["b"], isolate: ["b"]}));
  assert.throws(() => paths({...group, members: members.map((m) => ({...m, review_only: m.file === "c"}))}, valid));
  for (const relation of ["jpeg", "partial", "contains", "contained", "live", "screenshot", "audio_only", "unknown"]) {
    assert.throws(() => paths({...group, edges: [edge("a", "c", relation)]}, choice));
  }
});
test("locked decision needs exact members and the original direct proof", () => {
  const d = {
    ...common,
    kind: "decision",
    group: group.group,
    decision_id: crypto.randomUUID(),
    confirmed_at: new Date().toISOString(),
    action: "keep_selected",
    members: members.map(({file, token}) => ({file, token})),
    keep_ids: ["b"],
    quarantine_ids: ["a"],
    bindings: [group.edges[0].binding],
  };
  validateDecision(group, d);
  for (const changes of [
    {members: d.members.slice(1)},
    {bindings: []},
    {bindings: [edge("b", "a").binding]},
    {ticket: "short"},
    {library: "other"},
  ]) {
    assert.throws(() => validateDecision(group, {...d, ...changes}));
  }
  for (const [a, b, pref] of [
    [null, 10, "unknown"],
    [10, 10, "equal"],
    [5, 10, "a"],
    [10, 5, "b"],
  ]) {
    const m = manual({binding: d.bindings[0], left: {size: a, sample_bytes: 1}, right: {size: b}}, d.confirmed_at);
    assert.equal(m.size_preference, pref);
    validateDecision(group, {...d, manual_reviews: [m]});
  }
});
test("UTF-8 cap includes four bytes and rejects oversized responses", () => {
  const row = {v: 2, ok: true, id: "x", result: {body: "图"}};
  assert.equal(wireBytes(row), Buffer.byteLength(JSON.stringify(row)) + 4);
  row.result.body += "x".repeat(524288 - wireBytes(row));
  assert.ok(isVerdict(row, "x"));
  row.result.body += "x";
  assert.ok(!isVerdict(row, "x"));
});

const ambiguous = [1000, 5000].map((t) => ({q: [0, 0], r: [t, t + 500]}));
test("a screenshot has only a video time and preserves side on swap", () => {
  const media = {relation: "screenshot", left: {duration_ms: 0}, right: {duration_ms: 6000}};
  assert.equal(frameLabel(media, 0, 1000, false), "左侧图片 · 右侧视频 1000 ms");
  assert.equal(frameLabel(media, 0, 1000, true), "左侧视频 1000 ms · 右侧图片");
  assert.equal(
    frameLabel({...media, left: media.right, right: media.left}, 1000, 0, false),
    "左侧视频 1000 ms · 右侧图片",
  );
  assert.throws(() => frameLabel(media, 12, 1000, false));
  assert.throws(() => frameLabel(media, 0, 6000, false));
});

test("check rejects equal placements or static support before using any ticket or manual permission", () => {
  const g = {library: "library", revision: "generation"};
  const binding = {a: "a", b: "b", relation: "full", library: g.library, proof: "direct", ta: "ta", tb: "tb"};
  const edge = {binding, segments: [{q: [0, 500], r: [1000, 1500]}]};
  const check = {
    ...g,
    ...binding,
    ...edge,
    valid: true,
    accepted: true,
    manual: {b: {allowed: true}},
    ticket: "temporary",
  };
  assert.equal(checkedEdge(g, edge, check), check);
  for (const patch of [
    {accepted: false},
    {ambiguous},
    {ambiguity: "shared_windows"},
    {still: {alignment: "undetermined"}},
    {accepted: false, segments: [], ambiguous},
  ])
    assert.throws(() => checkedEdge(g, edge, {...check, ...patch}));
});

test("visual confirmation is scoped to one verified pair and its original proof", async () => {
  const first = edge("a", "c"), other = edge("b", "c");
  first.segments[0].orientation = 1;
  other.segments[0].orientation = 3;
  const g = {...group, edges: [first, other]};
  const component = members.map(m => ({...m, component:"G", state:"ready"}));
  let allowed = true;
  const link = {async call(op, {binding}) {
    if (op === "groups") return {revision:g.revision, complete:true, pending:0, components:[component]};
    assert.equal(op, "check");
    const e = g.edges.find(x => x.binding === binding);
    return {...common, ...binding, ...e, valid:true, accepted:true, manual:{b:{allowed}}};
  }};
  const one = {keep:["a"], isolate:["c"]}, two = {keep:["a","b"], isolate:["c"]};
  const reviewed = new Set([other]);
  await assert.rejects(authorize(link, g, one));
  await assert.rejects(authorize(link, g, one, reviewed));
  await assert.rejects(authorize(link, g, one, new Set([structuredClone(first)])));
  const chosen = await authorize(link, g, two, reviewed);
  assert.deepEqual(chosen, [other.binding]);
  assert.deepEqual(await authorize(link, g, two, undefined, chosen), chosen);
  await assert.rejects(authorize(link, g, one, undefined, chosen));
  await assert.rejects(authorize(link, g, two, undefined, [{...other.binding,proof:"different"}]));
  allowed = false;
  await assert.rejects(authorize(link, g, two, reviewed));
  await assert.rejects(authorize(link, g, two, undefined, chosen));
});

test("two IDs sharing an inode stay blocked via both direct edges to an independent copy", async () => {
  const g = {...group, edges: [edge("a", "c", "bytes"), edge("c", "b", "bytes"), edge("a", "b", "bytes")]};
  const states = members.map(({file, token}) => ({file, token, component: "G", state: "ready"}));
  const base = {revision: g.revision, complete: true, pending: 0};
  let directory = {...base, components: [states]},
    sharedFlag = false;
  const side = (id) => (id === "c" ? {allowed: true} : {allowed: sharedFlag, reason: "shared_file"});
  const link = {
    async call(op, p) {
      assert.equal(p.revision, g.revision);
      if (op === "groups") return directory;
      if (op === "members")
        return {...base, members: states.slice(p.after, p.after + 2), next: p.after === 0 ? 2 : null};
      assert.equal(op, "check");
      const {a, b} = p.binding;
      return {
        ...base,
        ...p.binding,
        binding: p.binding,
        segments: g.edges[0].segments,
        valid: true,
        accepted: true,
        eligible: false,
        manual: {a: side(a), b: side(b)},
      };
    },
  };
  const choice = {keep: ["a"], isolate: ["c"]};
  for (const page of [directory, {...base, members_paged: true}]) {
    directory = page;
    for (const id of ["a", "b"]) {
      for (sharedFlag of [false, true])
        await assert.rejects(authorize(link, g, {keep: ["c"], isolate: [id]}), /目标侧/);
      const bindings = await authorize(link, g, {keep: [id], isolate: ["c"]});
      assert.deepEqual(bindings, [g.edges[id === "a" ? 0 : 1].binding]);
    }
    await assert.rejects(
      authorize(link, {...g, members: [members[0], members[2]], edges: [g.edges[0]]}, choice),
      /完整成员/,
    );
  }
  for (const change of [{complete: false}, {pending: 1}, {revision: "stale"}, {components: [states.slice(1)]}]) {
    directory = {...base, ...change};
    await assert.rejects(authorize(link, g, choice));
  }
});

test("aligned pairs skip gaps, verify before and after, and reject a stale frame or ambiguity", async () => {
  const e = edge("a", "b", "partial");
  e.segments[0].r = [6000, 8000];
  const data = {
    ...e,
    ...e.binding,
    revision: group.revision,
    accepted: true,
    valid: true,
    frames: [
      [0, 6000],
      [999, 6999],
      [2000, 8000],
    ],
    ticket: "short",
    left: {duration_ms: 3000},
    right: {duration_ms: 9000},
  };
  const calls = [];
  let patch = {},
    drift = 0;
  const link = {
    async call(op, p) {
      calls.push(op);
      if (op === "check") return {...data, ...patch};
      assert.equal(op, "preview");
      assert.ok(p.frame < 2);
      assert.equal(p.revision, group.revision);
      return {ms: data.frames[p.frame][p.side === "a" ? 0 : 1] + drift, jpeg: "/9j/AAAA"};
    },
  };
  const run = () => compare(link, group, e, true, new AbortController().signal);
  const {pairs, partial} = await run();
  assert.ok(partial);
  assert.deepEqual(
    pairs.map((p) => p.label),
    ["左 6000 ms · 右 0 ms", "左 6999 ms · 右 999 ms"],
  );
  assert.deepEqual(calls, ["check", "preview", "preview", "preview", "preview", "check"]);
  drift = 1;
  await assert.rejects(run());
  for (patch of [{ambiguous}, {accepted: false}, {still: {q: [[0, 2000]]}}, {revision: "old"}, {ticket: null}]) {
    calls.length = 0;
    await assert.rejects(run());
    assert.deepEqual(calls, ["check"]);
  }
});

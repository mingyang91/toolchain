import {validManualReview, utc} from "./manual-review.js";
import {attention} from "./attention.js";
import {unambiguous, type Link, type Row} from "./native.js";

export const maxBytes = 4 * 1024 * 1024;
export function need(value: unknown, message = "审阅文件不完整或字段无效"): asserts value {
  if (!value) throw new Error(message);
}
const text = (v: unknown) => typeof v === "string" && /^[^\x00-\x1f\x7f/\\]{1,256}$/u.test(v) && v.trim() === v;
function fields(x: Row, keys: string[], optional: string[] = []) {
  need(
    x &&
      typeof x === "object" &&
      !Array.isArray(x) &&
      keys.every((k) => Object.hasOwn(x, k)) &&
      Object.keys(x).every((k) => keys.includes(k) || optional.includes(k)),
  );
}
export function same(a: any, b: any): boolean {
  if (a === b) return true;
  return (
    !!a &&
    !!b &&
    typeof a === "object" &&
    typeof b === "object" &&
    Array.isArray(a) === Array.isArray(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((k) => Object.hasOwn(b, k) && same(a[k], b[k]))
  );
}
export type Member = {file: string; token: string; review_only: boolean; meta?: Row};
export type Binding = {a: string; b: string; ta: string; tb: string; relation: string; proof: string; library: string};
export type Edge = {binding: Binding; segments: Row[]};
export type Group = {library: string; revision: string; group: string; members: Member[]; edges: Edge[]};
export type Snapshot = {ready: boolean; groups: Group[]; library: string; revision: string};
export const complete = (e: Edge) => ["bytes", "jpeg", "full"].includes(e.binding.relation);
export const actionable = (e: Edge) => ["bytes", "full"].includes(e.binding.relation);
export const members = (g: Group) => g.members.map(({file, token}) => ({file, token}));

function parse(line: string) {
  const stack: Set<string>[] = [];
  for (const [token] of line.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === "{") stack.push(new Set());
    if (token === "}") stack.pop();
    if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      need(stack.length && !stack.at(-1)!.has(key));
      stack.at(-1)!.add(key);
    }
  }
  return JSON.parse(line);
}
export function readReview(raw: string): Snapshot {
  need(new TextEncoder().encode(raw).length <= maxBytes);
  const [h, ...groups] = raw
    .replace(/\r?\n$/, "")
    .split(/\r?\n/)
    .map(parse);
  fields(h, ["v", "kind", "library", "revision", "ready", "groups"]);
  need(
    h.v === 2 &&
      h.kind === "review" &&
      text(h.library) &&
      typeof h.revision === "string" &&
      h.revision.length > 0 &&
      typeof h.ready === "boolean" &&
      h.groups === groups.length,
  );
  const ids = new Set(),
    tokens = new Map();
  for (const g of groups as Group[]) {
    fields(g, ["v", "kind", "library", "revision", "group", "members", "edges"]);
    need(
      (g as Row).v === 2 &&
        (g as Row).kind === "group" &&
        g.library === h.library &&
        g.revision === h.revision &&
        text(g.group) &&
        !ids.has(g.group) &&
        Array.isArray(g.members) &&
        g.members.length >= 2 &&
        Array.isArray(g.edges),
    );
    ids.add(g.group);
    const byId = new Map<string, Member>();
    for (const m of g.members) {
      fields(m, ["file", "token", "review_only"], ["meta"]);
      need(text(m.file) && text(m.token) && typeof m.review_only === "boolean" && !byId.has(m.file));
      if (tokens.has(m.file)) need(tokens.get(m.file) === m.token);
      tokens.set(m.file, m.token);
      byId.set(m.file, m);
      if (m.meta !== undefined) {
        fields(m.meta, [], ["size", "width", "height", "codec", "fps", "bitrate", "duration_ms", "audio_codec"]);
        for (const [k, v] of Object.entries(m.meta))
          need(
            v === null ||
              (k.endsWith("codec") ? text(v) : (k === "fps" ? Number.isFinite(v) : Number.isSafeInteger(v)) && v >= 0),
          );
      }
    }
    const seen = new Set();
    for (const e of g.edges) {
      fields(e, ["binding", "segments"]);
      const b = e.binding;
      fields(b, ["a", "b", "ta", "tb", "proof", "library", "relation"]);
      const key = JSON.stringify([b.a, b.b].sort());
      need(
        Object.values(b).every(text) &&
          b.library === g.library &&
          b.a !== b.b &&
          byId.get(b.a)?.token === b.ta &&
          byId.get(b.b)?.token === b.tb &&
          !seen.has(key) &&
          Array.isArray(e.segments),
      );
      seen.add(key);
      for (const s of e.segments) {
        fields(s, ["q", "r", "scale", "orientation"], ["votes", "crop", "hold", "joint"]);
        if (s.hold !== undefined)
          need(
            Array.isArray(s.hold) &&
              s.hold.length === 2 &&
              s.hold.every(Number.isSafeInteger) &&
              s.hold[0] >= 0 &&
              s.hold[0] < s.hold[1],
          );
        if (s.joint !== undefined) need(typeof s.joint === "boolean");
        need(
          Number.isFinite(s.scale) &&
            s.scale > 0 &&
            Number.isInteger(s.orientation) &&
            s.orientation >= 0 &&
            s.orientation <= 7,
        );
        for (const range of [s.q, s.r])
          need(
            Array.isArray(range) &&
              range.length === 2 &&
              range.every(Number.isSafeInteger) &&
              range[0] >= 0 &&
              (range[0] < range[1] || (range[1] === 0 && byId.get(range === s.q ? b.a : b.b)?.meta?.duration_ms === 0)),
          );
      }
    }
  }
  return {ready: h.ready, library: h.library, revision: h.revision, groups};
}

export async function verify(link: Link, g: Group, e: Edge) {
  const {binding} = e;
  const r = await link.call("check", {binding, revision: g.revision});
  return checkedEdge(g, e, r);
}

export function checkedEdge(g: Group, e: Edge, r: Row) {
  need(r.accepted === true && unambiguous(r), "关系未经唯一核实");
  return observedEdge(g, e, r);
}

export function observedEdge(g: Group, e: Edge, r: Row) {
  const {binding} = e;
  need(
    r.valid === true &&
      typeof r.accepted === "boolean" &&
      r.library === g.library &&
      r.revision === g.revision &&
      r.a === binding.a &&
      r.b === binding.b &&
      same(r.binding, binding) &&
      r.relation === binding.relation &&
      (binding.relation !== "jpeg" || (r.jpeg_reconstruction === true && r.bytes === false)) &&
      same(r.segments, e.segments),
    "原件或直接关系已变化",
  );
  return r;
}

export async function current(link: Link, g: Group) {
  const page = await link.call("groups", {after: 0, revision: g.revision});
  need(page.revision === g.revision && page.pending === 0 && page.complete === true, "目录未就绪");
  const all: Row[] = page.members_paged ? [] : page.components.flat();
  if (page.members_paged) {
    let after = 0;
    do {
      const batch = await link.call("members", {after, revision: g.revision});
      need(
        batch.complete === true &&
          batch.pending === 0 &&
          batch.revision === g.revision &&
          Array.isArray(batch.members) &&
          (batch.next === null || (Number.isSafeInteger(batch.next) && batch.next > after)),
      );
      all.push(...batch.members);
      after = batch.next;
    } while (after !== null);
  }
  const component = all.find((row) => row.file === g.members[0].file)?.component;
  need(typeof component === "string");
  const group = all.filter((m) => m.component === component);
  need(
    group.length === g.members.length &&
      g.members.every((m) => group.some((x) => x.file === m.file && x.token === m.token && x.state === "ready")),
    "当代完整成员无法核验",
  );
}
export type Choice = {keep: string[]; isolate: string[]};
export function paths(g: Group, {keep, isolate}: Choice, supports: (edge: Edge) => boolean = () => true) {
  need(
    keep.length &&
      new Set([...keep, ...isolate]).size === keep.length + isolate.length &&
      [...keep, ...isolate].every((id) => g.members.some((m) => m.file === id)) &&
      g.edges.every(actionable),
    "仅完整直接关系可选",
  );
  return isolate.map((id) => {
    need(
      g.members.some((m) => m.file === id && !m.review_only),
      "受保护成员只能保留",
    );
    const edge = g.edges.find(
      (e) => supports(e) && ((e.binding.a === id && keep.includes(e.binding.b)) ||
        (e.binding.b === id && keep.includes(e.binding.a))),
    );
    need(edge, "缺少到明确保留件的直接依据");
    return {edge, side: edge.binding.a === id ? "a" : "b"} as const;
  });
}
export function canIsolate(r: Row, side: "a" | "b", confirmed = false) {
  const permission = r.manual?.[side];
  return r.accepted === true && unambiguous(r) && ["bytes","full"].includes(r.relation) &&
    !r.hardlink && permission?.allowed === true && permission.reason !== "shared_file" && (confirmed || !attention(r));
}

export async function authorize(link: Link, g: Group, choice: Choice,
  reviewed: ReadonlySet<Edge> = new Set(), saved?: Binding[]) {
  // A confirmation applies to exactly the displayed pair. Re-export must
  // recheck the original direct proof even if another neighbour also fits.
  const required = paths(g, choice, (edge) => saved
    ? saved.some((b) => same(b, edge.binding))
    : !attention(edge) || reviewed.has(edge));
  await current(link, g);
  const rows = new Map<Edge, Row>();
  for (const e of g.edges) rows.set(e, await verify(link, g, e));
  return required.map(({edge, side}) => {
    const r = rows.get(edge)!;
    need(canIsolate(r, side, !!saved || reviewed.has(edge)), "目标侧没有人工隔离资格，或尚未确认这一对");
    return edge.binding;
  });
}

// Validate saved decisions against this exact import before restoring or
// downloading. A different retained neighbour may carry a valid direct proof.
export function validateDecision(g: Group, d: Row) {
  fields(
    d,
    [
      "v",
      "kind",
      "library",
      "revision",
      "group",
      "decision_id",
      "confirmed_at",
      "members",
      "action",
      "keep_ids",
      "quarantine_ids",
      "bindings",
    ],
    ["manual_reviews"],
  );
  need(
    d.v === 2 &&
      d.kind === "decision" &&
      d.library === g.library &&
      d.revision === g.revision &&
      d.group === g.group &&
      same(d.members, members(g)) &&
      typeof d.decision_id === "string" &&
      /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(d.decision_id) &&
      utc(d.confirmed_at),
  );
  const {action, keep_ids: keep, quarantine_ids: isolate, bindings} = d;
  need(Array.isArray(keep) && Array.isArray(isolate) && Array.isArray(bindings));
  if (action === "keep_selected") {
    paths(g, {keep, isolate});
    need(bindings.length === isolate.length);
    for (const id of isolate)
      need(
        bindings.some((b) =>
          g.edges.some(
            (e) => same(e.binding, b) && ((b.a === id && keep.includes(b.b)) || (b.b === id && keep.includes(b.a))),
          ),
        ),
      );
  } else {
    need(
      !isolate.length &&
        !bindings.length &&
        ((action === "defer" && !keep.length) ||
          (action === "keep_all" &&
            same(
              keep,
              g.members.map((m) => m.file),
            ))),
    );
  }
  if (d.manual_reviews !== undefined) {
    need(Array.isArray(d.manual_reviews));
    for (const m of d.manual_reviews) {
      fields(m, ["a", "b", "ta", "tb", "confirmed_at", "status", "a_file_bytes", "b_file_bytes", "size_preference"]);
      const {a, b, ta, tb, ...record} = m;
      need(
        g.edges.some(({binding: x}) => x.a === a && x.b === b && x.ta === ta && x.tb === tb) &&
          validManualReview(record) &&
          record.confirmed_at <= d.confirmed_at,
      );
    }
  }
}

import {attention, caution} from "./attention.js";
import {setupInspection} from "./preflight-ui.js";
import {Link, type Row} from "./native.js";
import {
  validateDecision,
  authorize,
  canIsolate,
  actionable,
  current,
  maxBytes,
  members,
  need,
  readReview,
  same,
  verify,
  type Edge,
  type Group,
  type Snapshot,
} from "./review-format.js";
import {compare, manual, NoPreview} from "./review-media.js";
import {mediaParameters, renderPairs, parameters} from "./comparison-ui.js";

async function hash(bytes: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const file = get<HTMLInputElement>("source"),
  groups = get<HTMLSelectElement>("groups"),
  root = get("group");
const statusLine = get("status"),
  download = get<HTMLButtonElement>("export");
const note = (text: string) => {
  statusLine.textContent = text;
};
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "") {
  const n = document.createElement(tag);
  n.textContent = text;
  return n;
}
function button(label: string, id: string, run: () => void) {
  const b = node("button", label);
  b.id = id;
  b.onclick = run;
  return b;
}

let snapshot: Snapshot | undefined,
  key = "",
  saved = new Map<string, string>(),
  busy = false;
let view = new AbortController(),
  load = 0;
const evidence = node("div"),
  choices = node("fieldset"),
  reviewed = new Set<Edge>(),
  recorded = new Map<Edge, Row>();
evidence.className = "comparison";
choices.className = "choices";
function expire() {
  view.abort();
  view = new AbortController();
  evidence.replaceChildren();
  root.querySelector(".relation")?.replaceChildren();
  root.querySelector(".attention")?.remove();
  const choose = get<HTMLButtonElement>("selected");
  if (choose) choose.disabled = true;
  for (const el of choices.querySelectorAll<HTMLOptionElement>('option[value="isolate"]')) {
    if (el.selected) (el.parentElement as HTMLSelectElement).value = "";
    el.disabled = true;
  }
}
const link = new Link(() => {
  reviewed.clear();
  recorded.clear();
  expire();
  note("本机连接或依据失效，已清除画面。可保留或暂缓。");
});
function progress() {
  download.disabled = busy || !saved.size;
  get("progress").textContent = "已确认 " + saved.size + " / " + groups.length;
  for (const [i, opt] of [...groups.options].entries()) {
    const {group:id, edges} = snapshot!.groups[i];
    const attentionNeeded = !edges.length || edges.some((e) => !!attention(e));
    opt.text = (saved.has(id) ? "✓ " : "") + id + (attentionNeeded ? " · 需要人工确认" : "");
  }
}
function store(next: Map<string, string>) {
  localStorage.setItem(key, JSON.stringify([...next]));
  saved = next;
}
async function guarded(run: () => Promise<void>) {
  if (busy) return;
  busy = true;
  get<HTMLButtonElement>("inspect-mode").disabled = true;
  groups.disabled = choices.disabled = download.disabled = true;
  root.inert = true;
  get<HTMLButtonElement>("choose-file").disabled = true;
  try {
    await run();
  } catch {
    reviewed.clear();
    recorded.clear();
    expire();
    note("无法核验当前原件、资格或目录版本。已停止，请重新加载。");
  } finally {
    groups.disabled = choices.disabled = root.inert = busy = false;
    get<HTMLButtonElement>("choose-file").disabled = false;
    get<HTMLButtonElement>("inspect-mode").disabled = false;
    progress();
  }
}
get("choose-file").onclick = () => file.click();
file.onchange = async () => {
  const f = file.files?.[0];
  if (!f || busy) return;
  const n = ++load;
  note("正在读取审阅文件…");
  file.value = "";
  expire();
  root.replaceChildren();
  groups.replaceChildren();
  saved.clear();
  snapshot = undefined;
  download.disabled = true;
  document.querySelector("main")!.hidden = true;
  try {
    need(f.size <= maxBytes);
    const bytes = new Uint8Array(await f.arrayBuffer());
    const raw = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    if (load !== n) return;
    const s = readReview(raw);
    const fingerprint = await hash(bytes);
    if (load !== n) return;
    key = "review2:" + fingerprint;
    const restored = new Map<string, string>(JSON.parse(localStorage.getItem(key) ?? "[]"));
    for (const [id, line] of restored) {
      const g = s.groups.find((x) => x.group === id),
        d = JSON.parse(line);
      need(g);
      validateDecision(g, d);
    }
    saved = restored;
    snapshot = s;
    for (const g of s.groups) groups.add(new Option(g.group, g.group));
    groups.selectedIndex = 0;
    document.querySelector("main")!.hidden = false;
    render();
  } catch {
    if (load === n) note("审阅文件无效、过大或不完整");
  }
};
groups.onchange = () => render();

async function revalidate(g: Group, d: Row) {
  validateDecision(g, d);
  if (d.action === "keep_selected") {
    need(snapshot?.ready);
    const bindings = await authorize(link, g, {keep: d.keep_ids, isolate: d.quarantine_ids}, undefined, d.bindings);
    need(same(bindings, d.bindings));
  }
  for (const m of d.manual_reviews ?? []) {
    const edge = g.edges.find((e) => e.binding.a === m.a && e.binding.b === m.b);
    need(edge && same(m, manual(await verify(link, g, edge), m.confirmed_at)));
  }
}
async function confirmGroup(g: Group, action: string) {
  const keep_ids: string[] = [],
    quarantine_ids: string[] = [];
  for (const [i, m] of g.members.entries()) {
    const choice = choices.querySelectorAll("select")[i].value;
    if (action === "keep_all" || (action === "keep_selected" && choice === "keep")) keep_ids.push(m.file);
    if (action === "keep_selected" && choice === "isolate") quarantine_ids.push(m.file);
  }
  if (action === "keep_selected") need(snapshot?.ready);
  const bindings =
    action === "keep_selected" ? await authorize(link, g, {keep: keep_ids, isolate: quarantine_ids}, reviewed) : [];
  const d = {
    v: 2,
    kind: "decision",
    decision_id: crypto.randomUUID(),
    confirmed_at: new Date().toISOString(),
    library: g.library,
    revision: g.revision,
    group: g.group,
    members: members(g),
    action,
    keep_ids,
    quarantine_ids,
    bindings,
    manual_reviews: recorded.size ? [...recorded.values()] : undefined,
  };
  await revalidate(g, d);
  need(!saved.has(g.group));
  store(new Map(saved).set(g.group, JSON.stringify(d)));
  render();
}
download.onclick = () =>
  void guarded(async () => {
    const version = load;
    const lines = [...saved.values()];
    need(lines.length);
    for (const line of lines) {
      const d = JSON.parse(line),
        g = snapshot?.groups.find((x) => x.group === d.group);
      need(g);
      await revalidate(g, d);
    }
    need(load === version && localStorage.getItem(key) === JSON.stringify([...saved]));
    const a = node("a");
    a.download = "local-review-decisions-v2.jsonl";
    const url = URL.createObjectURL(new Blob([lines.join("\n") + "\n"], {type: "application/x-ndjson"}));
    a.href = url;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    note("已导出 " + lines.length + " 组。已交付的文件无法远程撤回。");
  });

function render() {
  expire();
  reviewed.clear();
  root.replaceChildren();
  choices.replaceChildren();
  recorded.clear();
  progress();
  const g = snapshot?.groups[groups.selectedIndex];
  if (!g) {
    note("没有可审阅的组");
    return;
  }
  const frozen = saved.get(g.group);
  const canChoose = snapshot!.ready && g.edges.length > 0 && g.edges.every(actionable);
  const pair = node("select");
  pair.id = "pair";
  pair.setAttribute("aria-label", "对照成员与关系");
  let flipped = false;
  const relationship = node("p");
  relationship.className = "relation";
  const describe = (relation: string, reverse: boolean) => {
    switch (relation) {
      case "contains":
        return reverse ? "右侧包含左侧" : "左侧包含右侧";
      case "contained":
        return reverse ? "左侧包含右侧" : "右侧包含左侧";
      case "bytes":
        return "整件字节一致";
      case "jpeg":
        return "可还原同一 JPEG，两件只读";
      case "full":
        return "整件画面相符";
      case "partial":
        return "局部画面重合";
      case "screenshot":
        return "截图与视频画面对应";
      case "audio_only":
        return "仅有音频候选，视频结论未知";
      case "live":
        return "实况媒体关联";
      default:
        return "关系未知";
    }
  };
  const label = ({a, b, relation}: Edge["binding"], reverse: boolean) =>
    describe(relation, reverse) + " · " + (reverse ? b + " ↔ " + a : a + " ↔ " + b);
  for (const {binding} of g.edges) pair.add(new Option(label(binding, false)));
  const bar = node("div");
  bar.className = "actions";
  bar.append(
    pair,
    button("换侧", "flip", () => {
      flipped = !flipped;
      void show();
    }),
    button("重新核验", "retry", () => void show()),
  );
  pair.onchange = () => {
    flipped = false;
    void show();
  };
  root.append(node("h2", g.group), bar, relationship, evidence);
  choices.append(node("legend", "逐件选择 · 未选项保留"));
  for (const m of g.members) {
    const label = node("label", m.file + (m.review_only ? " · 仅审阅" : ""));
    label.className = "choice";
    const select = node("select");
    select.dataset.file = m.file;
    for (const [name, value] of [
      ["未选择", ""],
      ["保留", "keep"],
      ["拟隔离", "isolate"],
    ])
      select.add(new Option(name, value));
    select.options[2].disabled = true;
    label.append(select);
    choices.append(label);
  }
  if (frozen) {
    const d = JSON.parse(frozen);
    root.append(
      node(
        "p",
        d.action === "defer"
          ? "已暂缓"
          : "保留 " + d.keep_ids.join("、") + " · 拟隔离 " + (d.quarantine_ids.join("、") || "无"),
      ),
      button(
        "撤销本机决定",
        "undo",
        () =>
          void guarded(async () => {
            const next = new Map(saved);
            next.delete(g.group);
            store(next);
            render();
          }),
      ),
    );
  } else if (snapshot!.ready) {
    if (canChoose) {
      const choose = button("确认所选", "selected", () => void guarded(() => confirmGroup(g, "keep_selected")));
      choose.disabled = true;
      root.append(choices, choose);
    } else
      root.append(
        node(
          "p",
          g.edges.some((e) => e.binding.relation === "jpeg")
            ? "可逆 JPEG/JXL · 仅供审阅，两侧均不可隔离。"
            : "本组缺少可处置的整件关系，只能保留或暂缓。",
        ),
      );
    root.append(
      button("全部保留", "all", () => void guarded(() => confirmGroup(g, "keep_all"))),
      button("暂缓", "defer", () => void guarded(() => confirmGroup(g, "defer"))),
    );
  }
  async function show() {
    expire();
    const signal = view.signal;
    const e = g!.edges[pair.selectedIndex];
    if (!e) {
      note("需要人工确认 · 没有直接依据，可保留或暂缓。");
      return;
    }
    for (const [i, option] of [...pair.options].entries())
      option.text = label(g!.edges[i].binding, i === pair.selectedIndex && flipped);
    relationship.textContent = "正在核验原件…";
    note("正在核验原件…");
    try {
      const {pairs, r, partial, image} = await compare(link, g!, e, flipped, signal);
      if (signal.aborted) return;
      const warning = attention(r);
      const allowed = new Set<string>();
      if (canChoose && !frozen) {
        await current(link, g!);
        for (const edge of g!.edges) {
          const row = edge === e ? r : await verify(link, g!, edge);
          for (const side of ["a", "b"] as const)
            if (canIsolate(row, side, reviewed.has(edge))) allowed.add(edge.binding[side]);
        }
      }
      if (signal.aborted) return;
      const choose = get<HTMLButtonElement>("selected");
      if (choose) choose.disabled = false;
      for (const [i, select] of [...choices.querySelectorAll("select")].entries()) {
        const m = g!.members[i];
        select.options[2].disabled = m.review_only || !allowed.has(m.file);
      }
      const names: [string, string] = flipped ? [r.b, r.a] : [r.a, r.b];
      const metrics = mediaParameters(
        image ? "image" : "video",
        parameters(flipped ? r.right : r.left),
        parameters(flipped ? r.left : r.right),
        names,
      );
      const pictures = renderPairs(
        pairs,
        () =>
          void guarded(async () => {
            const time = new Date().toISOString();
            const result = manual(await verify(link, g!, e), time);
            signal.throwIfAborted();
            recorded.set(e, result);
            const pref = result.size_preference;
            note(
              pref === "equal"
                ? "整件大小相等"
                : pref === "unknown"
                  ? "整件大小未知"
                  : e.binding[pref === "a" ? "a" : "b"] + " 较小，仍需确认选择",
            );
          }),
        names,
        partial,
      );
      pictures.querySelector<HTMLButtonElement>("[data-manual]")!.disabled = !!frozen || !snapshot!.ready;
      relationship.textContent = describe(e.binding.relation, flipped);
      if (warning) {
        const notice = caution(warning);
        const candidate = (["a", "b"] as const).some((side) =>
          canIsolate(r, side, true) && g!.members.some((m) => m.file === e.binding[side] && !m.review_only));
        if (canChoose && !frozen && candidate) {
          if (reviewed.has(e)) notice.append(" · 这一对已核对");
          else {
            const confirm = button("已看过画面，确认这一对内容相同", "confirm-pair", () => {
              if (signal.aborted || document.hidden || !confirm.isConnected) return;
              void guarded(async () => {
                await verify(link, g!, e);
                signal.throwIfAborted();
                reviewed.add(e);
                await show();
              });
            });
            notice.append(" ", confirm);
          }
        }
        relationship.after(notice);
      }
      evidence.replaceChildren(metrics, pictures);
      note(!snapshot!.ready ? "目录未就绪，仅供浏览" : frozen ? "已确认，导出前将重新核验" : "原件与直接关系已核验");
    } catch (err) {
      if (!signal.aborted) {
        reviewed.clear();
        recorded.clear();
        expire();
        if (err instanceof NoPreview) {
          relationship.textContent = describe(e.binding.relation, flipped);
          relationship.after(caution(err.message));
          note("没有唯一可用的对照画面。请核对原件，可保留或暂缓。");
          return;
        }
        note("需要人工确认 · 原件或关系不可核验，可保留或暂缓。");
      }
    }
  }
  void show();
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    reviewed.clear();
    expire();
  }
});
window.addEventListener("pagehide", () => link.close());
window.addEventListener("storage", (event) => {
  if (event.key === key) location.reload();
});

setupInspection(() => {
  reviewed.clear();
  expire();
  if (snapshot) note("画面已清除。请点「重新核验」继续。");
});

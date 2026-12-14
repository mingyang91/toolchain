import {attention} from "./attention.js";
import {Link, unambiguous, type Row} from "./native.js";

function expect(value: unknown): asserts value {
  if (!value) throw new Error("protocol_error");
}
function object(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
const text = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value);
const name = (value: unknown) => text(value) && value !== "." && value !== ".." && !/[\\/]/.test(value);
const exact = (row: Row, keys: string) => object(row) && Object.keys(row).sort().join(",") === keys;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

export interface Offer {
  label: string;
  size: number;
  expires_ms: number;
  ref: string;
}
export function offers(row: Row, now = Date.now()): Offer[] {
  expect(
    exact(row, "items,library,revision") &&
      text(row.library) &&
      text(row.revision) &&
      Array.isArray(row.items) &&
      row.items.length <= 32,
  );
  const seen = new Set<string>();
  for (const i of row.items) {
    expect(
      exact(i, "expires_ms,label,ref,size") &&
        name(i.label) &&
        positive(i.size) &&
        text(i.ref) &&
        !seen.has(i.ref) &&
        positive(i.expires_ms),
    );
    if (i.expires_ms <= now) throw new Error("expired");
    expect(i.expires_ms <= now + 900000);
    seen.add(i.ref);
  }
  return row.items;
}
const hitKeys = new Set(
  "b state identity relation accepted eligible score pdq sscd inliers routes segments ambiguous still audio coverage_q coverage_r gaps gaps_r bytes jpeg_reconstruction sampled".split(
    " ",
  ),
);
const span = (s: unknown): s is [number, number] =>
  Array.isArray(s) && s.length === 2 && s.every((n) => Number.isSafeInteger(n) && n >= 0) && s[0] <= s[1];
function interval(s: [number, number]) {
  return s[0] === s[1] ? s[0] + " ms" : s[0] + "–" + s[1] + " ms";
}
function mapping(s: Row, shot: boolean) {
  expect(object(s) && span(s.q) && span(s.r));
  const label = (x: [number, number]) => (shot && x[0] === 0 && x[1] === 0 ? "图片" : interval(x));
  if (!shot) expect(s.q[0] < s.q[1] && s.r[0] < s.r[1]);
  return "待查件 " + label(s.q) + " → 库内 " + label(s.r);
}
const partial: Record<string, string> = {
  contained: "待查件是库内文件的片段",
  contains: "待查件包含库内文件，可能还有其他内容",
  partial: "仅有局部画面重合",
  screenshot: "截图与视频画面对应",
};
const whole: Record<string, string> = {
  bytes: "整件字节一致",
  jpeg: "可还原同一 JPEG",
  full: "整件画面相符",
};

export function verdict(row: Row, library: string, revision: string) {
  expect(exact(row, "hits,identity,library,revision,status") && Array.isArray(row.hits));
  expect(text(row.library) && text(row.revision));
  if (row.library !== library || row.revision !== revision) throw new Error("stale");
  expect(["matched", "no_match", "insufficient", "no_visual"].includes(row.status));
  const results = row.hits.map((h: Row) => {
    expect(
      object(h) &&
        Object.keys(h).every((k) => hitKeys.has(k)) &&
        name(h.b) &&
        h.eligible === false &&
        typeof h.accepted === "boolean" &&
        typeof h.relation === "string" &&
        Array.isArray(h.segments) &&
        Array.isArray(h.audio),
    );
    const notes: string[] = [];
    const audio = h.audio.some((a: Row) => object(a) && a.accepted === true);
    if (audio) notes.push("另有音频候选，不能据此判断画面相同。");
    const unique = unambiguous(h);
    const accepted = row.status === "matched" && h.accepted && unique && h.state === "ready";
    for (const spans of [h.gaps, h.gaps_r]) expect(Array.isArray(spans) && spans.every(span));
    const gaps = h.gaps.length + h.gaps_r.length;
    let title = "画面关系未知";
    if (h.still != null) title = "静止画面相符，无法定位，整件未知";
    else if (!unique) title = "有多处可能位置，整件未知";
    else if (
      accepted &&
      !gaps &&
      Object.hasOwn(whole, h.relation) &&
      h.identity === "same" &&
      h.sampled === false &&
      (h.relation !== "bytes" || h.bytes === true) &&
      (h.relation !== "jpeg" || h.jpeg_reconstruction === true)
    ) {
      title = whole[h.relation];
    } else if (accepted && Object.hasOwn(partial, h.relation) && h.segments.length) {
      title = partial[h.relation] + "，整件未知";
      notes.push(...h.segments.map((s: Row) => mapping(s, h.relation === "screenshot")));
    }
    if (accepted && gaps) {
      if (h.gaps.length) notes.push("待查件未覆盖 " + h.gaps.map(interval).join("、"));
      if (h.gaps_r.length) notes.push("库内未覆盖 " + h.gaps_r.map(interval).join("、"));
    }
    const routes = h.routes;
    if (object(routes)) {
      const parts = [
        ["pdq", "PDQ"],
        ["sscd", "SSCD"],
        ["audio", "音频"],
      ]
        .filter(([k]) => routes[k] === "searched")
        .map(([, label]) => label);
      if (parts.length) notes.push("已核对 " + parts.join("、"));
    }
    const warning = attention({...h, accepted}) || (title === "画面关系未知" ? "需要人工确认 · 画面关系未确定" : "");
    return {file: h.b, title, notes, audio, warning};
  });
  // A nonempty library may return ranked diagnostics even on a visual miss.
  const missed = row.status === "no_match" && row.identity === "unknown" &&
    row.hits.every((h:Row) => !h.accepted && h.state === "ready" && h.identity === "unknown" &&
      (h.relation === "unknown" || h.relation === "audio_only") && !h.bytes && !h.jpeg_reconstruction &&
      h.sampled === false && unambiguous(h) && h.routes?.pdq === "searched" && h.routes?.sscd === "searched");
  const summary =
    row.status === "no_visual"
      ? "没有可比画面，整件未知。"
      : missed
        ? "本次未找到匹配。可查范围仅限当前本机库中已就绪的可比画面。请确认本机库已建好并完成核对。"
        : row.status === "matched" && results.length
          ? "按本机返回顺序列出候选，请逐项核对关系。"
          : "证据不足，整件未知。";
  return {summary: ["no_visual", "insufficient"].includes(row.status) ? "需要人工确认 · " + summary : summary, results: missed || row.status === "no_visual" ? results.filter((r) => r.audio) : results};
}

export const help = "请点「选择已看过画质的文件」逐件确认。已通过本机媒体工具提供文件时，可直接读取待查文件。";
const failure: Record<string, string> = {
  expired: "文件已变化或授权已失效。",
  stale: "本机库或目录版本已变化。",
  denied: "本机未允许此次检查。",
  timeout: "检查超时，尚无结论。",
  protocol_error: "本机接口或返回内容不符合要求。",
};
type State = {
  message: string;
  busy?: boolean;
  items?: Omit<Offer, "ref">[];
  result?: ReturnType<typeof verdict>;
  label?: string;
};
export class Inspection {
  private link?: Link;
  private list: Offer[] = [];
  private library = "";
  private revision = "";
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private render: (state: State) => void) {}
  clear(message = help) {
    clearTimeout(this.timer);
    const old = this.link;
    this.link = undefined;
    this.list = [];
    this.library = this.revision = "";
    old?.close();
    this.render({message});
  }
  private stop(link: Link, reason: string) {
    if (this.link === link)
      this.clear((Object.hasOwn(failure, reason) ? failure[reason] : "本机连接中断或文件不可核验。") + " " + help);
  }
  private deadline(link: Link, at: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(link, "expired"), Math.max(0, at - Date.now()));
  }
  async read() {
    this.clear();
    const link: Link = new Link((reason) => this.stop(link, reason ?? ""));
    this.link = link;
    this.render({message: "正在读取本次授权…", busy: true});
    try {
      const row = await link.call("offers", {});
      if (this.link !== link) return;
      this.list = offers(row);
      if (!this.list.length) return this.clear("当前没有待查文件。" + help);
      this.library = row.library;
      this.revision = row.revision;
      this.deadline(link, Math.min(...this.list.map((x) => x.expires_ms)));
      this.render({
        message: "只检查你点选的一件。授权仅可使用一次，最长有效 15 分钟。",
        items: this.list.map(({label, size, expires_ms}) => ({label, size, expires_ms})),
      });
    } catch (e) {
      this.stop(link, e instanceof Error ? e.message : "");
    }
  }
  async inspect(index: number) {
    const link = this.link;
    if (!link) return;
    const item = this.list[index];
    if (!item || item.expires_ms <= Date.now()) return this.stop(link, "expired");
    this.list = [];
    this.deadline(link, item.expires_ms);
    this.render({message: "正在核对整件，长视频可能需要几分钟。请保持本页可见。", busy: true, label: item.label});
    try {
      const row = await link.call("preflight", {ref: item.ref, revision: this.revision});
      if (this.link !== link) return;
      if (item.expires_ms <= Date.now()) return this.stop(link, "expired");
      const result = verdict(row, this.library, this.revision);
      this.render({message: result.summary, result, label: item.label});
    } catch (e) {
      this.stop(link, e instanceof Error ? e.message : "");
    }
  }
}

import type {Row} from "./native.js";
export type MediaParams = {
  file_bytes?: number;
  width?: number;
  height?: number;
  codec?: string;
  duration_ms?: number;
  fps?: number | null;
  bitrate?: number | null;
};
export function parameters(row: Row): MediaParams {
  const {width, height, codec, fps, bitrate, size, duration_ms} = row;
  return {
    width,
    height,
    codec,
    fps,
    bitrate,
    duration_ms: Number.isSafeInteger(duration_ms) && duration_ms > 0 ? duration_ms : undefined,
    file_bytes: Number.isSafeInteger(size) && size > 0 ? size : undefined,
  };
}
export type ComparisonPair = {part: number; left: string; right: string; label: string};

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}

function button(label: string, run: () => void, quiet = false): HTMLButtonElement {
  const element = node("button", label, quiet ? "quiet" : undefined);
  element.type = "button";
  element.addEventListener("click", run);
  return element;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = bytes < 1024 * 1024 ? "KiB" : "MiB";
  return `${(bytes / (units === "KiB" ? 1024 : 1024 * 1024)).toLocaleString("zh-CN", {maximumFractionDigits: 1})} ${units}`;
}

export function mediaParameters(
  kind: "video" | "image",
  left: MediaParams,
  right: MediaParams,
  names: [string, string],
): HTMLElement {
  const side = (label: string, source?: MediaParams) => {
    const grid = source?.width && source?.height ? [source.width, source.height] : undefined;
    const fields = node("dl");
    const field = (key: string, value: string) => fields.append(node("dt", key), node("dd", value));
    field("分辨率", grid?.join(" × ") ?? "未知");
    field("编码", source?.codec ?? "未知");
    field("整件大小", source?.file_bytes === undefined ? "未知" : formatBytes(source.file_bytes));
    if (kind === "video") {
      if (left?.duration_ms || right?.duration_ms)
        field(
          "整件时长",
          source?.duration_ms
            ? (source.duration_ms / 1000).toLocaleString("zh-CN", {maximumFractionDigits: 3}) + " 秒"
            : "未知",
        );
      field("帧率", source?.fps ? source.fps.toFixed(2) + " fps" : "未知");
      field("视频码率", source?.bitrate ? Math.round(source.bitrate / 1000) + " kb/s" : "未知");
    }
    const column = node("div");
    column.append(node("h3", label), fields);
    return column;
  };
  const table = node("div", undefined, "comparison-params");
  table.append(side(names[0], left), side(names[1], right));
  return table;
}

export function renderPairs(
  pairs: ComparisonPair[],
  confirm: (part: number) => void,
  names: [string, string],
  partial = false,
  web = false,
): HTMLElement {
  const section = node("div");
  const local = (url: string) =>
    /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(url) && url.length < 1_000_000;
  const ready = pairs.slice(0, 3).filter((pair) => local(pair.left) && local(pair.right));
  if (!ready.length) {
    section.textContent = "这次没有可安全对齐的预览画面";
    return section;
  }
  let active = 0;
  const controls = node("div", undefined, "compare-controls");
  const figure = node("figure");
  const grid = node("div", undefined, "compare-frames");
  const left = node("img"),
    right = node("img");
  left.alt = `${names[0]}对齐画面`;
  right.alt = `${names[1]}对齐画面`;
  const leftCell = node("div"),
    rightCell = node("div");
  leftCell.append(node("h3", `A ${names[0]}`), left);
  rightCell.append(node("h3", `B ${names[1]}`), right);
  grid.append(leftCell, rightCell);
  const caption = node("figcaption");
  const switchers = ready.map((_, index) => button(`第 ${index + 1} 组`, () => show(index), true));
  function show(index: number): void {
    active = index;
    const pair = ready[index];
    left.src = pair.left;
    right.src = pair.right;
    caption.textContent = pair.label;
    switchers.forEach((element, part) => element.setAttribute("aria-pressed", String(part === index)));
  }
  if (ready.length > 1) controls.append(...switchers);
  figure.append(grid, caption, controls);
  const action = button(web?"看不出差别，不替换":"看不出差别", () => confirm(ready[active].part));
  action.dataset.manual = "";
  section.dataset.pairCount = String(ready.length);
  section.append(figure);
  if (partial) section.append(node("p", web?"这里只对比了部分画面，替换前请看完整视频。":"这里只对照重合画面。较小文件可能缺少内容，大小按整件计算。", "partial-scope"));
  section.append(action);
  show(0);
  return section;
}

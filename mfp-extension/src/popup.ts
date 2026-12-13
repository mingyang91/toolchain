import {hostPattern, httpOrigin} from "./media.js";
import {labels, type PopupState, type Row} from "./view.js";

const site = document.querySelector<HTMLElement>("#site")!;
const access = document.querySelector<HTMLElement>("#access")!;
const mode = document.querySelector<HTMLElement>("#mode")!;
const notice = document.querySelector<HTMLElement>("#notice")!;
const permission = document.querySelector<HTMLButtonElement>("#permission")!;
const results = document.querySelector<HTMLElement>("#results")!;
const empty = document.querySelector<HTMLElement>("#empty")!;
const list = document.querySelector<HTMLUListElement>("#rows")!;
const actionLabel = {skip: "跳过", prompt: "提示", continue: "继续核验"};
const networkLabel = {hls: "HLS", dash: "DASH", segment: "片段", image: "图片", video: "视频"};
let current: {tab: number; origin: string; authorized: boolean} | undefined;
let refreshNumber = 0;

function note(text: string): void {
  notice.textContent = text;
  notice.hidden = !text;
}

function paragraph(className: string, text: string): HTMLParagraphElement {
  const line = document.createElement("p");
  line.className = className;
  line.textContent = text;
  return line;
}

function rowElement(row: Row): HTMLLIElement {
  const line = document.createElement("li");
  line.className = "row";
  line.dataset.code = row.code;
  if (row.code === "hit" || row.code === "source_alias") line.classList.add("match");
  if (row.code === "protected") line.classList.add("protected");
  const detail = row.via && row.site ? ` · ${networkLabel[row.via]} · ${new URL(row.site).host}` : "";
  const ids = row.resourceIds?.length ? ` · 资源 ${row.resourceIds.map(id => id.slice(0, 12)).join(" / ")}` : "";
  const meter = row.requests === undefined || row.bytes === undefined
    ? (row.code === "interrupted" ? "中断前计量不可得" : "等待计量")
    : `${row.requests} 次请求 · 实读 ${row.bytes.toLocaleString("zh-CN")} B`;
  line.append(paragraph("kind", row.media === "image" ? "图片" : "视频"),
    paragraph("summary", (row.objectSlot ? `视频 ${row.objectSlot} · ` : "") + labels[row.code] + detail + ids), paragraph("count", meter + (row.localBytes ? ` · 本机 Blob ${row.localBytes} B` : "")));
  return line;
}

async function refresh(): Promise<void> {
  const sequence = ++refreshNumber;
  try {
    const [tab] = await chrome.tabs.query({active: true, lastFocusedWindow: true});
    const origin = httpOrigin(tab?.url);
    const state = tab?.id !== undefined && origin
      ? await chrome.runtime.sendMessage({type: "popupState", tab: tab.id}) as PopupState | false : false;
    if (sequence !== refreshNumber) return;
    if (!origin || tab?.id === undefined) {
      current = undefined;
      site.textContent = "当前页面";
      access.textContent = "请在网页中打开此弹窗";
      permission.hidden = mode.hidden = results.hidden = true;
      return;
    }
    if (!state) throw new Error("state unavailable");
    current = {tab: tab.id, origin, authorized: state.authorized};
    site.textContent = new URL(origin).host;
    access.textContent = state.authorized ? "本站已授权" : "本站尚未授权";
    mode.textContent = `浅查 · ${actionLabel[state.action]}`;
    mode.hidden = results.hidden = !state.authorized;
    permission.hidden = false;
    permission.classList.toggle("secondary", state.authorized);
    permission.textContent = state.authorized ? "撤回" : "授权本站";
    empty.hidden = state.rows.length > 0;
    list.replaceChildren(...state.rows.map(rowElement));
    if (state.authorized && state.action === "continue" && state.rows.some(row => row.code === "hit")) note(labels.unsupported);
    else if (notice.textContent === labels.unsupported) note("");
  } catch {
    if (sequence === refreshNumber) {
      current = undefined;
      access.textContent = "暂时无法读取此页状态";
      permission.hidden = mode.hidden = results.hidden = true;
    }
  }
}

permission.addEventListener("click", async () => {
  const selected = current;
  if (!selected || permission.disabled) return;
  note("");
  permission.disabled = true;
  try {
    const granted = selected.authorized || await chrome.permissions.request({origins: [hostPattern(selected.origin)]});
    if (!granted) return note("本站授权未开启");
    if (!await chrome.runtime.sendMessage({type: selected.authorized ? "revoke" : "grant", origin: selected.origin, tab: selected.tab})) {
      note("无法保存站点授权");
    }
  } catch {
    note("无法更改站点授权");
  } finally {
    permission.disabled = false;
    await refresh();
  }
});
document.querySelector("#settings")!.addEventListener("click", () => {
  void chrome.runtime.openOptionsPage().catch(() => note("无法打开设置"));
});
chrome.storage.onChanged.addListener(() => { void refresh(); });
void refresh();

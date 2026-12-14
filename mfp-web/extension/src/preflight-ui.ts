import {chooseFile} from "./choose.js";
import {caution} from "./attention.js";
import {Inspection} from "./preflight.js";
import {formatBytes} from "./comparison-ui.js";

const get = (id: string) => document.getElementById(id)!;
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text: string) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

export function setupInspection(leaveReview: () => void) {
  const read = get("read-offers") as HTMLButtonElement;
  const pick = get("pick-file") as HTMLButtonElement;
  let selection: AbortController | undefined;
  function abandon() {
    selection?.abort();
    selection = undefined;
    inspection.clear();
  }
  const content = get("inspect-content"),
    status = get("inspect-status");
  const inspection = new Inspection(({message, busy, items, result, label}) => {
    read.disabled = pick.disabled = !!busy || !!selection;
    content.replaceChildren();
    status.textContent = message;
    status.classList.toggle("attention", message.includes("需要人工确认"));
    if (label) content.append(node("h2", label));
    for (const [index, file] of (items ?? []).entries()) {
      const item = node("div", "");
      const details = node("div", "");
      details.append(
        node("strong", index + 1 + ". " + file.label),
        node("small", formatBytes(file.size) + " · 有效至 " + new Date(file.expires_ms).toLocaleTimeString("zh-CN")),
      );
      const button = node("button", "检查此件");
      button.setAttribute("aria-label", "检查第 " + (index + 1) + " 件 " + file.label);
      button.onclick = () => {
        if (button.isConnected) void inspection.inspect(index);
      };
      item.append(details, button);
      content.append(item);
    }
    for (const [index, hit] of (result?.results ?? []).entries()) {
      const card = node("article", "");
      card.append(node("h3", index + 1 + ". 库内 " + hit.file), node("p", hit.title));
      if (hit.warning) card.append(caution(hit.warning));
      for (const note of hit.notes) card.append(node("small", note));
      content.append(card);
    }
  });
  const review = get("review-mode"),
    inspect = get("inspect-mode");
  function show(checking: boolean) {
    if (get("review-pane").hidden === checking) return;
    if (checking) leaveReview();
    abandon();
    get("review-pane").hidden = checking;
    get("inspect-pane").hidden = !checking;
    review.setAttribute("aria-pressed", String(!checking));
    inspect.setAttribute("aria-pressed", String(checking));
  }
  review.onclick = () => show(false);
  inspect.onclick = () => show(true);
  pick.onclick = async (ev) => {
    if (!ev.isTrusted || document.hidden || get("inspect-pane").hidden || selection) return;
    const controller = selection = new AbortController();
    inspection.clear("请在系统窗口中选一件文件并确认画质。");
    try {
      await chooseFile(controller.signal);
      if (controller.signal.aborted) return;
      selection = undefined;
      await inspection.read();
    } catch (error) {
      if (controller.signal.aborted) return;
      selection = undefined;
      const message = error instanceof Error ? error.message : "";
      inspection.clear(message === "cancelled" ? "已取消选件。" :
        message === "picker_unavailable" ? "没有连接本机选件工具。可先在本机签收，再读取待查文件。" :
        "未取得授权。请在待查目录选择已下载的普通文件，确认文件未变后重试。");
    }
  };
  read.onclick = () => {
    if (!get("inspect-pane").hidden && !document.hidden) void inspection.read();
  };
  if (location.hash==="#inspect") show(true);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) abandon();
  });
  window.addEventListener("pagehide", abandon);
}

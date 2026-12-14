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
  const content = get("inspect-content"),
    status = get("inspect-status");
  const inspection = new Inspection(({message, busy, items, result, label}) => {
    read.disabled = !!busy;
    content.replaceChildren();
    status.textContent = message;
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
      for (const note of hit.notes) card.append(node("small", note));
      content.append(card);
    }
  });
  const review = get("review-mode"),
    inspect = get("inspect-mode");
  function show(checking: boolean) {
    if (get("review-pane").hidden === checking) return;
    if (checking) leaveReview();
    inspection.clear();
    get("review-pane").hidden = checking;
    get("inspect-pane").hidden = !checking;
    review.setAttribute("aria-pressed", String(!checking));
    inspect.setAttribute("aria-pressed", String(checking));
  }
  review.onclick = () => show(false);
  inspect.onclick = () => show(true);
  read.onclick = () => {
    if (!get("inspect-pane").hidden && !document.hidden) void inspection.read();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) inspection.clear();
  });
  window.addEventListener("pagehide", () => inspection.clear());
}

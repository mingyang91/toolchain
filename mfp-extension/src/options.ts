import {hostPattern, httpOrigin, type Settings, type SiteAction} from "./media.js";

const selectors: [SiteAction, string][] = [["inherit", "沿用默认"], ["skip", "跳过"], ["prompt", "提示"], ["continue", "继续核验"]];
const status = document.querySelector<HTMLElement>("#status")!;
const sites = document.querySelector<HTMLElement>("#sites")!;
const empty = document.querySelector<HTMLElement>("#none")!;
const field = document.querySelector<HTMLInputElement>("#origin")!;
const form = document.querySelector<HTMLFormElement>("#add-site")!;
const radios = [...document.querySelectorAll<HTMLInputElement>('input[name="hit-action"]')];

function notice(message: string): void {
  status.textContent = message;
  status.hidden = !message;
}

async function write(value: object): Promise<void> {
  notice("");
  try {
    if (!await chrome.runtime.sendMessage(value)) notice("无法保存设置");
    await render();
  } catch {
    notice("无法保存设置");
  }
}

function siteRow(origin: string, action: SiteAction): HTMLLIElement {
  const row = document.createElement("li");
  row.className = "row site-row";
  const name = document.createElement("span");
  name.textContent = origin;
  const select = document.createElement("select");
  select.setAttribute("aria-label", `${origin} 的处理方式`);
  for (const [value, label] of selectors) select.add(new Option(label, value, false, value === action));
  select.addEventListener("change", () => { void write({type: "siteAction", origin, action: select.value}); });
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "secondary";
  remove.textContent = "撤回";
  remove.setAttribute("aria-label", `撤回 ${origin} 授权`);
  remove.addEventListener("click", () => { void write({type: "revoke", origin}); });
  row.append(name, select, remove);
  return row;
}

async function render(): Promise<void> {
  const config = await chrome.runtime.sendMessage({type: "settings"}) as Settings | false;
  if (!config) return notice("无法读取设置");
  for (const radio of radios) radio.checked = radio.value === config.defaultAction;
  const items = Object.entries(config.sites).sort(([left], [right]) => left.localeCompare(right));
  sites.replaceChildren(...items.map(([origin, action]) => siteRow(origin, action)));
  empty.hidden = items.length > 0;
}

for (const radio of radios) {
  radio.addEventListener("change", () => { void write({type: "defaultAction", action: radio.value}); });
}
form.addEventListener("submit", async event => {
  event.preventDefault();
  const origin = httpOrigin(field.value.trim());
  if (!origin) return notice("请输入 HTTP 或 HTTPS 站点地址");
  try {
    if (!await chrome.permissions.request({origins: [hostPattern(origin)]})) return notice("站点授权未开启");
    await write({type: "grant", origin});
    if (status.hidden) field.value = "";
  } catch {
    notice("无法申请站点授权");
  }
});
void render().catch(() => notice("无法读取设置"));

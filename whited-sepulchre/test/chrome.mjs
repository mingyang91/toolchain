// 测试用的独立 Chrome：临时 user-data-dir（/tmp 下，用完删除）+ --load-extension + CDP
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 只用 Chrome for Testing：品牌版 Chrome 不认 --load-extension，也不该碰用户自己的浏览器。
// 先看 WS_CHROME，再找 Playwright 缓存里版本号最大的 chromium-*，最后找 /Applications 下的 Chrome for Testing。
const CFT = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const playwrightChrome = () => {
  const cache = `${process.env.HOME}/Library/Caches/ms-playwright`;
  let dirs = [];
  try { dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)); } catch { return []; }
  return dirs
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    .flatMap((d) => ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac'].map((p) => `${cache}/${d}/${p}/${CFT}`));
};
export const CHROME = [process.env.WS_CHROME, ...playwrightChrome(), `/Applications/${CFT}`]
  .find((p) => p && existsSync(p));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = []; }
  static async open(port) {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const c = new Cdp(ws);
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id === undefined) { c.events.push(m); return; }
      const p = c.pending.get(m.id);
      if (!p) return;
      c.pending.delete(m.id);
      if (m.error) p.reject(new Error(JSON.stringify(m.error)));
      else p.resolve(m.result);
    });
    return c;
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async eval(expression, sessionId) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  // 按一下再松开；up=false 时只按下（模拟“松开事件丢了”）
  async key(sessionId, { key, code, vk, text }, up = true) {
    await this.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text } : {}) }, sessionId);
    if (up) await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, sessionId);
  }
  close() { this.ws.close(); }
}

export const SPACE = { key: ' ', code: 'Space', vk: 32, text: ' ' };
export const ESC = { key: 'Escape', code: 'Escape', vk: 27 };

/** 把扩展目录复制到临时路径后加载：路径和仓库不同，正好验证 manifest key 让 ID 不变 */
export const launch = async ({ extSrc, port = 0, headless = true, extraArgs = [], nativeHosts = [] }) => {
  if (!CHROME) {
    throw new Error('找不到 Chrome for Testing：运行 npx playwright install chromium，或用 WS_CHROME 指向它的可执行文件');
  }
  const work = mkdtempSync(join(tmpdir(), 'ws-chrome-'));
  const ext = join(work, 'ext');
  cpSync(extSrc, ext, { recursive: true, filter: (src) => !/node_modules|\/build|\/test|\/scripts|\/tools|\.git|seed-settings\.json/.test(src.slice(extSrc.length)) });
  const profile = join(work, 'profile');
  // Chrome 的用户级 native host 清单目录就是 <user-data-dir>/NativeMessagingHosts；
  // 放进临时 profile，测完随目录一起删掉，不碰真实 Chrome 配置。
  // 目录总是建好并交给调用方：Chrome 每次连接都重新读清单，测试中途增删清单就能换 host。
  const hostsDir = join(profile, 'NativeMessagingHosts');
  mkdirSync(hostsDir, { recursive: true });
  for (const host of nativeHosts) writeFileSync(join(hostsDir, `${host.name}.json`), JSON.stringify(host, null, 2));
  // 默认让 Chrome 自己挑调试端口（0），再从这个临时 profile 的 DevToolsActivePort 里读出来：
  // 连上的一定是刚起的这一个浏览器。指定了端口而它已经有别的程序在答话时不启动
  if (port !== 0 && await fetch(`http://127.0.0.1:${port}/json/version`).then(() => true, () => false)) {
    rmSync(work, { recursive: true, force: true });
    throw new Error(`调试端口 ${port} 已被别的程序占用，先结束它再跑`);
  }
  const proc = spawn(CHROME, [
    ...(headless ? ['--headless=new'] : []),
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--disable-extensions-except=${ext}`,
    `--load-extension=${ext}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--host-resolver-rules=MAP *.test 127.0.0.1',
    '--no-proxy-server',   // 本机若有系统代理，.test 会被代理拦下
    ...extraArgs,
    'about:blank',
  ], { stdio: 'ignore' });
  let c;
  try {
    let cdpPort = port;
    for (let i = 0; i < 80; i++) {
      try {
        if (port === 0) cdpPort = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
        if (cdpPort > 0) { await fetch(`http://127.0.0.1:${cdpPort}/json/version`); break; }
      } catch { /* 还没起来 */ }
      await sleep(250);
    }
    c = await Cdp.open(cdpPort);
  } catch (err) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw err;
  }
  const stop = async () => {
    try { c.close(); } catch { /* ignore */ }
    const exited = new Promise((r) => proc.once('exit', r));
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    await Promise.race([exited, sleep(3000)]);
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  return { c, ext, work, hostsDir, stop };
};

/** manifest key 固定下来的扩展 ID（路径变了也不变） */
export const EXT_ID = 'lpchajlokhmnppgnancdkbfehhkfmkeh';

/** 连上本扩展的 service worker（Chrome for Testing 自带几个同名 background.js 的组件扩展，按 ID 认） */
export const attachWorker = async (c, file = 'background.js') => {
  for (let i = 0; i < 40; i++) {
    const { targetInfos } = await c.send('Target.getTargets');
    const w = targetInfos.find((t) => t.type === 'service_worker' && t.url === `chrome-extension://${EXT_ID}/${file}`);
    if (w) {
      const { sessionId } = await c.send('Target.attachToTarget', { targetId: w.targetId, flatten: true });
      // 刚起来的 worker 可能还没跑完顶层脚本，等到 chrome.* 可用
      for (let j = 0; j < 40; j++) {
        try { if (await c.eval(`typeof chrome === 'object' && typeof chrome.tabs === 'object'`, sessionId)) break; } catch { /* 还没就绪 */ }
        await sleep(100);
      }
      return { info: w, sessionId, eval: (expr) => c.eval(expr, sessionId) };
    }
    await sleep(250);
  }
  return null;
};

export const openPage = async (c, url) => {
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
  await c.send('Page.enable', {}, sessionId);
  await c.send('Page.navigate', { url }, sessionId);
  for (let i = 0; i < 80; i++) {
    try {
      const ok = await c.eval(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`, sessionId);
      if (ok) break;
    } catch { /* 导航中 */ }
    await sleep(100);
  }
  return { targetId, sessionId };
};

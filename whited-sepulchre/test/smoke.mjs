// 端到端冒烟：启动真实 Chrome，把编译后的 patch.js / main-core.js 以 document_start 注入页面
// （等价于扩展 MAIN world 注入），检查：
//   1) 离焦守卫：hasFocus() 恒真、hidden 恒假、blur 监听注册不上
//   2) 网页全屏：requestFullscreen 变成 CSS 全屏，fullscreenElement 同步，exitFullscreen 还原
//   3) 响度均衡：媒体进了音频图，__tcPause 能暂停
//   4) 跨标签页：两个同源标签页互相看见（BroadcastChannel），HUD 因此出现
//   5) 扩展本体能在 Chrome 里加载（service worker 起来了），ID 由 manifest key 固定
//   6) 纯逻辑：暂停/恢复状态机、域名规范化、图标优先级（test/unit.mjs，node vm）
//   7) 端到端：三连空格全局暂停/恢复（两个标签 + 跨域 iframe）、图标三态、popup 加入/移除、
//      首次安装种子、三连 Esc 在窗口全屏下不再退出全屏
//   8) 站点补丁的动态注册：重复 / 并发同步不报 Duplicate script ID，条目与设置一致，改设置后按新域名注入
//   9) 头部追踪的连接状态：没装 / 装错 / 起不来的本机程序、状态帧与坏帧、旧版 host、重新检测、
//      service worker 重启后重连、关掉开关后复位；弹窗状态行写的是观察到的事实
//  10) 弹窗里的工作状态：没有 / 一个 / 两个 / 三个标签发声时空间音频那一行和逐个列出的标签，
//      页面确认已生效、没有生效、不回答三种结果；头部追踪在当前标签里有没有用上，关掉后写未启用
// 用法：npm run smoke
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { EXT_ID, attachWorker, launch, sleep } from './chrome.mjs';
import { e2e } from './e2e.mjs';
import { runUnit } from './unit.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
// 端口让别人占着时不该整轮测试失败：HTTP 用系统分配的空闲端口；
// CDP 端口由 Chrome 自己挑，launch 从临时 profile 里读出来，连上的只会是自己起的那个 Chrome
let PORT_HTTP = 0;

const PAGE = `<!doctype html><meta charset="utf-8"><title>smoke</title>
<body><audio id="a" src="/tone.wav" loop></audio>
<video id="v" width="160" height="90" src="/tone.wav" muted loop></video>
<script>
  // 旧版 Tampermonkey 脚本的兼容节点：每 100 ms 重写自己，main-core 应该把它摘掉
  window.addEventListener('load', () => {
    const b = document.createElement('div');
    b.id = '__loud_badge';
    b.textContent = 'TM';
    document.body.appendChild(b);
    setInterval(() => { b.textContent = 'TM'; }, 100);
    // 真实播放器也是走 play()，自动播放不会触发被 patch 的方法
    document.getElementById('a').play().catch(() => {});
  });
</script>`;

// 440 Hz 正弦（8 kHz / 16 bit 单声道）：真实样本才能测出电平
const tone = (seconds) => {
  const rate = 8000;
  const n = rate * seconds;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000), 44 + i * 2);
  return buf;
};
const wav = tone(1);
// 8 秒的那一份给「页面卡住不回答」用：主线程卡住的几秒里这一段还没放完，标签一直在发声
const longWav = tone(8);
const LONG_TITLE = '一个标题特别长的页面：Long Title That Would Not Fit In A Popup Row — 第二段还在继续写下去';

// 全局暂停用的页面：一个在播的 <video>；/frame 里再嵌一个跨域 iframe，iframe 里也有一个在播的 <video>
const MEDIA = (extra = '') => `<!doctype html><meta charset="utf-8"><title>media</title>
<body><video id="v" src="http://media.test:${PORT_HTTP}/tone.wav" loop autoplay></video>
<input id="t">${extra}
<script>
  const v = document.getElementById('v');
  v.play().catch(() => {});
  // 像 YouTube 一样：空格切换播放 / 暂停（输入框里不算）
  addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.key !== ' ' || e.target instanceof HTMLInputElement) return;
    e.preventDefault();
    if (v.paused) v.play().catch(() => {}); else v.pause();
    (window.__toggles ??= []).push(v.paused ? 'paused' : 'playing');
  });
</script>`;

const server = createServer((req, res) => {
  if (req.url === '/blank') {
    // 没有媒体元素的页面：验证头部姿态不会为了更新 listener 去创建 AudioContext
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset="utf-8"><title>blank</title><body>');
    return;
  }
  if (req.url === '/tone.wav' || req.url === '/long.wav') {
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(req.url === '/long.wav' ? longWav : wav);
    return;
  }
  if (req.url === '/long') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE.replaceAll('/tone.wav', '/long.wav').replace('<title>smoke</title>', `<title>${LONG_TITLE}</title>`));
    return;
  }
  if (req.url?.startsWith('/media')) {
    const extra = req.url === '/media/frame'
      ? `<iframe id="f" src="http://other.test:${PORT_HTTP}/media/inner" width="200" height="100"></iframe>` : '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(MEDIA(extra));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
};

let session = null;

try {
  await runUnit(check);

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('测试服务器没有拿到端口');
  PORT_HTTP = addr.port;
  // 扩展目录复制到随机临时路径再加载：ID 仍是固定值，说明 manifest key 生效。
  // 模拟姿态 host 的清单写进临时 profile 的 NativeMessagingHosts/，不碰真实 Chrome 配置。
  const simHost = {
    name: 'com.whitedsepulchre.spatial_probe',
    description: 'simulated AirPods pose host（smoke）',
    path: join(ROOT, 'tools/sim-pose.mjs'),
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXT_ID}/`],
  };
  // 临时 profile 只隔离用户级的清单目录；系统级目录里若登记了同名的本机程序，删掉临时清单后
  // 浏览器会去拉起那一个（可能是真实的姿态程序）。有的话不跑，也不去动它。
  // 146 之前的 Chrome for Testing 读的是正式版 Chrome 的系统级目录，所以那一处也看
  const systemHost = [
    '/Library/Google/ChromeForTesting/NativeMessagingHosts',
    '/Library/Google/Chrome/NativeMessagingHosts',
    '/Library/Application Support/Chromium/NativeMessagingHosts',
  ].map((dir) => join(dir, `${simHost.name}.json`)).find((p) => existsSync(p));
  if (systemHost) throw new Error(`系统级目录里登记了同名的本机程序：${systemHost}。测试浏览器可能连到它而不是模拟 host，这一轮不跑；请在没有这份登记的环境里跑`);
  session = await launch({ extSrc: ROOT, nativeHosts: [simHost] });
  const { c } = session;

  const worker = await attachWorker(c);
  check('扩展加载（background.js 起为 service worker）', Boolean(worker), worker?.info.url.slice(0, 46));
  check('扩展 ID 不随路径变（manifest key）', worker?.info.url.startsWith(`chrome-extension://${EXT_ID}/`), EXT_ID);

  const patchSrc = readFileSync(join(ROOT, 'patch.js'), 'utf8');

  const openTab = async (path) => {
    const { targetId } = await c.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true });
    await c.send('Page.enable', {}, sessionId);
    await c.send('Page.addScriptToEvaluateOnNewDocument', { source: patchSrc }, sessionId);
    // main-core.js 由扩展自己的 MAIN world content script 注入（真加载了扩展才会有）；
    // patch.js 只对设置里的域名动态注册，127.0.0.1 不在其中，这里手动补上
    await c.send('Page.navigate', { url: `http://127.0.0.1:${PORT_HTTP}${path}` }, sessionId);
    for (let i = 0; i < 60; i++) {
      if (await c.eval('document.readyState', sessionId) === 'complete') break;
      await sleep(100);
    }
    return sessionId;
  };

  const a = await openTab('/video/0');
  await sleep(2500);

  const probe = `(() => {
    const v = document.getElementById('v');
    const before = {
      loud: window.__wsLoud ? window.__wsLoud() : null,
      pause: typeof window.__tcPause,
      hud: document.getElementById('__ws_hud')?.style.display ?? 'missing',
      badge: document.querySelectorAll('#__loud_badge').length,
      hasFocus: document.hasFocus(),
      hidden: document.hidden,
      blurDropped: (() => { let hit = false; window.addEventListener('blur', () => { hit = true; }); return hit; })(),
    };
    v.requestFullscreen();
    const fsOn = { api: document.fullscreenElement === v, cls: v.classList.contains('__web_fs') };
    document.exitFullscreen();
    const fsOff = { api: document.fullscreenElement, cls: v.classList.contains('__web_fs') };
    return JSON.stringify({ before, fsOn, fsOff, paused: window.__tcPause() });
  })()`;

  const p = JSON.parse(await c.eval(probe, a));

  check('MAIN world 注入', p.before.loud !== null && p.before.pause === 'function', p.before.loud);
  check('媒体进了音频图', (p.before.loud?.media ?? 0) >= 1, p.before.loud?.media);
  check('单标签页不显示 HUD', p.before.hud === 'none', p.before.hud);
  check('TM 兼容节点被摘除', p.before.badge === 0, p.before.badge);
  check('离焦守卫', p.before.hasFocus === true && p.before.hidden === false, p.before);
  check('blur 监听被吞', p.before.blurDropped === false);
  check('网页全屏进入', p.fsOn.api === true && p.fsOn.cls === true, p.fsOn);
  check('网页全屏退出', p.fsOff.api === null && p.fsOff.cls === false, p.fsOff);
  check('__tcPause 暂停媒体', p.paused >= 1, p.paused);
  // 继续播，后面要看两个标签页都在播时的均衡面板
  await c.eval(`document.getElementById('a').play().catch(() => {})`, a);

  // 第二个同源标签页：BroadcastChannel 能看到对方，HUD 出现
  const b = await openTab('/video/1');
  await sleep(2500);
  const two = JSON.parse(await c.eval(`JSON.stringify({
    loud: window.__wsLoud(),
    hud: document.getElementById('__ws_hud')?.style.display ?? 'missing',
    rows: document.querySelectorAll('#__ws_rows > div').length,
  })`, a));
  check('跨标签页看见对方', (two.loud?.peers ?? 0) >= 1 && (two.loud?.count ?? 0) >= 2, two.loud);
  check('HUD 出现且两行', two.hud === 'block' && two.rows === 2, { hud: two.hud, rows: two.rows });

  await c.eval('window.__tcPause()', b);
  await c.eval('window.__tcPause()', a);

  await e2e(c, worker, check, PORT_HTTP, { dir: session.hostsDir, work: session.work, sim: simHost });
} catch (err) {
  check('运行未抛错', false, String(err?.stack ?? err));
} finally {
  await session?.stop();
  try { server.close(); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);


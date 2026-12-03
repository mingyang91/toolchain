// 按窗口位置定位与弹窗拖动：在一个有两块显示器的 Chrome for Testing 里加载扩展，实际移动窗口、把标签拖进别的窗口、
// 换参照显示器，在弹窗里拖动卡片、用键盘微调、复位，逐步读页面里声像节点的方位。
// 显示器用 --screen-info 模拟：主显示器 1600×900（1x）在左，右边一块 2560×1600 的 Retina（2x，DIP 1280×800）。
// 用法：npm run window-e2e（不出声时用 WS_CHROME 指向追加 --disable-audio-output 的包装脚本）
// 可选：SHOT_DIR=<目录> 时把弹窗截图写进去
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { EXT_ID, attachWorker, launch, sleep } from './chrome.mjs';
import { loadShared } from './unit.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const SCREENS = "{0,0 1600x900 label='main'}{1600,0 2560x1600 label='right' devicePixelRatio=2}";

const tone = (seconds) => {
  const rate = 8000;
  const n = rate * seconds;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 12000), 44 + i * 2);
  return buf;
};
const wav = tone(2);
const page = (title) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body><audio id="a" src="/tone.wav" loop></audio>
<script>addEventListener('load', () => document.getElementById('a').play().catch(() => {}));</script>`;
const server = createServer((req, res) => {
  if (req.url === '/tone.wav') { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wav); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page(req.url === '/b' ? '窗口 B 的视频' : '窗口 A 的音乐'));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
};
const near = (a, b, tol = 0.15) => typeof a === 'number' && Math.abs(a - b) <= tol;
const until = async (read, ok, ms = 6000) => {
  const end = Date.now() + ms;
  let v = await read();
  while (!ok(v) && Date.now() < end) { await sleep(150); v = await read(); }
  return v;
};

const shared = loadShared();
const { c, stop } = await launch({ extSrc: ROOT, extraArgs: [`--screen-info=${SCREENS}`] });
try {
  const w = await attachWorker(c);
  const W = (e) => w.eval(e);
  const displays = await W(`chrome.system.display.getInfo().then((ds) => ds.map((d) => ({ id: d.id, isPrimary: d.isPrimary, bounds: d.bounds })))`);
  const right = displays.find((d) => !d.isPrimary);
  check('准备：两块显示器，右边那块（2x）的 DIP 边界紧接在主显示器右边', displays.length === 2 && right?.bounds.left === 1600 && right.bounds.width === 1280, displays);

  // 两个窗口：A 在主显示器左半，B 在右半
  const mkWin = (path, b) => W(`chrome.windows.create({ url: 'http://${path}.test:${port}/${path}', ...${JSON.stringify(b)} })
      .then((w) => ({ win: w.id, tab: w.tabs[0].id }))`);
  const A = await mkWin('a', { left: 0, top: 0, width: 800, height: 800 });
  const B = await mkWin('b', { left: 800, top: 0, width: 800, height: 800 });
  const audible = () => W(`chrome.tabs.query({ audible: true }).then((ts) => ts.map((t) => t.id).sort())`);
  const both = await until(audible, (ids) => ids.includes(A.tab) && ids.includes(B.tab), 8000);
  check('准备：两个窗口里的页面都在发声（--disable-audio-output 下 audible 照常）', both.includes(A.tab) && both.includes(B.tab), both);

  const az = (tab) => W(`chrome.scripting.executeScript({ target: { tabId: ${tab} }, world: 'MAIN',
      func: () => (window.__wsSpatial ? window.__wsSpatial() : null) }).then((fs) => fs[0]?.result ?? null)`)
    .then((s) => (s && s.on ? { az: s.az, x: s.panners[0]?.x ?? null } : { az: null }));
  const pair = async () => ({ a: (await az(A.tab)).az, b: (await az(B.tab)).az });
  const wait2 = (want, ms) => until(pair, (p) => near(p.a, want.a) && near(p.b, want.b), ms);
  const bounds = (win) => W(`chrome.windows.get(${win}).then((w) => ({ left: w.left, top: w.top, width: w.width, height: w.height }))`);

  // 1) 左右两个窗口：A 在左 26.6°、B 在右 26.6°
  const p1 = await wait2({ a: -26.6, b: 26.6 });
  const s1 = await az(A.tab);
  check('左右两个窗口：左半屏窗口里的声音在左 26.6°，右半屏的在右 26.6°（页面里声像节点的实际方位）',
    near(p1.a, -26.6) && near(p1.b, 26.6) && s1.x < 0, { ...p1, ax: s1.x, A: await bounds(A.win), B: await bounds(B.win) });

  // 2) 把窗口 B 挪到右边那块显示器（只发一次 windows.update；后台靠 onBoundsChanged 得知）
  await W(`chrome.windows.update(${B.win}, { left: 1700, top: 50, width: 1000, height: 700 }).then(() => true)`);
  const p2 = await wait2({ a: -26.6, b: 60 });
  check('窗口挪到右边的显示器：它里面的声音跟到右 60°，另一个窗口的不动', near(p2.a, -26.6) && near(p2.b, 60), { ...p2, B: await bounds(B.win) });

  // 3) 把 B 的标签拖进窗口 A（onAttached）：两路在同一个窗口里，围着 A 的方向拉开，A 原来的标签在左
  await W(`chrome.tabs.move(${B.tab}, { windowId: ${A.win}, index: -1 }).then(() => true)`);
  const p3 = await wait2({ a: -41.6, b: -11.6 });
  check('标签拖进别的窗口：跟着新窗口走，两路围着窗口 A 的方向拉开 30°（-41.6° / -11.6°）', near(p3.a, -41.6) && near(p3.b, -11.6), p3);

  // 4) 再把它拖出来成为右边显示器上的新窗口
  const B2 = await W(`chrome.windows.create({ tabId: ${B.tab}, left: 1700, top: 50, width: 1000, height: 700 }).then((w) => w.id)`);
  const p4 = await wait2({ a: -26.6, b: 60 });
  check('标签拖出来成为新窗口：回到右边显示器的方向', near(p4.a, -26.6) && near(p4.b, 60), p4);

  // 5) 参照显示器换成右边那块：主显示器上的窗口到了左边尽头，右边那块上的窗口在正前附近
  const setRef = (id) => W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], spatialRef: ${JSON.stringify(id)} } })).then(() => true)`);
  await setRef(right.id);
  const p5 = await wait2({ a: -60, b: -3.6 });
  check('参照换成右边的显示器：主显示器上的窗口在左 60°，右边那块上的窗口在左 3.6°（正前附近）', near(p5.a, -60) && near(p5.b, -3.6), p5);
  await setRef('');
  await wait2({ a: -26.6, b: 60 });

  // 6) 弹窗：开在右边显示器上的一个小窗口里（不发声，不参与定位）
  const pop = await W(`chrome.windows.create({ url: 'chrome-extension://${EXT_ID}/popup.html', type: 'popup', left: 2400, top: 0, width: 330, height: 760 }).then((w) => w.id)`);
  let P = null;
  for (let i = 0; i < 40 && !P; i++) {
    const { targetInfos } = await c.send('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'page' && x.url === `chrome-extension://${EXT_ID}/popup.html`);
    if (t) P = (await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })).sessionId;
    else await sleep(150);
  }
  await c.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 720, deviceScaleFactor: 2, mobile: false }, P);
  const ui = () => c.eval(`JSON.stringify([...document.querySelectorAll('#spatialTabs .soundCard')].map((b) => {
      const r = b.getBoundingClientRect();
      return { tab: Number(b.dataset.tab), title: b.title, manual: b.classList.contains('manual'), x: r.x, y: r.y, w: r.width, h: r.height };
    }))`, P).then(JSON.parse);
  const cards = await until(ui, (u) => u.length === 2, 6000);
  const cardA = cards.find((x) => x.tab === A.tab);
  const cardB = cards.find((x) => x.tab === B.tab);
  check('弹窗：两张卡片，左右位置对应方位（A 在左、B 在右），标题里写明位置来自窗口所在的显示器',
    cards.length === 2 && cardA.x < cardB.x && /自动 · 窗口在主显示器/.test(cardA.title) && /自动 · 窗口在显示器 2/.test(cardB.title), cards);

  // 拖动 A 的卡片：按住、横向移动、松开（CDP 的真实鼠标事件，页面收到的是可信的 pointer 事件）
  const fieldW = await c.eval(`document.getElementById('spatialTabs').clientWidth`, P);
  const target = 40;
  const dx = Math.round(((target - -26.6) * fieldW) / 180);
  const x0 = cardA.x + cardA.w / 2;
  const y0 = cardA.y + cardA.h / 2;
  const mouse = (type, x, extra = {}) => c.send('Input.dispatchMouseEvent', { type, x, y: y0, button: 'left', pointerType: 'mouse', ...extra }, P);
  await mouse('mousePressed', x0, { buttons: 1, clickCount: 1 });
  for (let k = 1; k <= 8; k++) { await mouse('mouseMoved', x0 + (dx * k) / 8, { buttons: 1 }); await sleep(20); }
  const midDrag = await ui();
  await mouse('mouseReleased', x0 + dx, { buttons: 0, clickCount: 1 });
  const manualNow = () => W(`chrome.storage.session.get('ws.spatialManual').then((o) => o['ws.spatialManual'] ?? {})`);
  const stored = await until(manualNow, (m) => m[A.tab] !== undefined, 3000);
  const want = stored[A.tab];
  const p6 = await until(pair, (p) => near(p.a, want), 4000);
  const afterDrop = await until(ui, (u) => u.find((x) => x.tab === A.tab)?.manual === true, 4000);
  check(`拖动卡片：手动位置写进会话存储（约右 ${target}°），页面里的声音跟过去，卡片变成虚线框、留在放下的位置`,
    Math.abs(want - target) <= 2 && near(p6.a, want) && afterDrop.find((x) => x.tab === A.tab)?.x > cardA.x + dx / 2 &&
    midDrag.find((x) => x.tab === A.tab)?.x > cardA.x,
    { fieldW, dx, stored, page: p6, before: cardA.x, during: midDrag.find((x) => x.tab === A.tab)?.x, after: afterDrop.find((x) => x.tab === A.tab) });
  const detailsOpen = await c.eval(`document.getElementById('spatialDetails').open`, P);
  check('拖动结束时不当作点击（详情没有被展开）', detailsOpen === false, { detailsOpen });

  // 手动位置覆盖自动位置：窗口 A 再移动，它不动；B 照常跟着窗口
  await W(`chrome.windows.update(${A.win}, { left: 800, top: 0 }).then(() => true)`);
  await W(`chrome.windows.update(${B2}, { left: 0, top: 0, width: 800, height: 800 }).then(() => true)`);
  const p7 = await until(pair, (p) => near(p.b, -26.6), 4000);
  check('手动放过的标签：窗口再移动它也不动；另一个标签照常跟着窗口（B 移到左半屏，左 26.6°）', near(p7.a, want) && near(p7.b, -26.6), p7);

  // 截图：展开详情，能看到位置来源与「复位到自动」
  await c.eval(`(() => { const d = document.getElementById('spatialDetails'); if (!d.open) d.querySelector('summary').click(); return true; })()`, P);
  await sleep(1300);
  const shotDir = process.env.SHOT_DIR;
  const shot = async (name) => {
    if (!shotDir) return null;
    const { data } = await c.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, P);
    const file = `${shotDir}/${name}`;
    writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  };
  const diagText = await c.eval(`document.getElementById('spatialDiag').innerText`, P);
  const autoBtn = await c.eval(`!document.getElementById('spatialAuto').hidden`, P);
  check('详情里写明位置来源（手动 / 自动 · 窗口在哪块显示器），手动的那条有「复位到自动」，旁边有「全部自动」按钮',
    /手动/.test(diagText) && /自动 · 窗口在主显示器/.test(diagText) && /复位到自动/.test(diagText) && autoBtn, { diagText, autoBtn });
  const file1 = await shot('popup-drag.png');

  // 键盘：B 的卡片获得焦点后按左方向键，手动放到它当前方位左边 5°
  await c.eval(`document.querySelector('.soundCard[data-tab="${B.tab}"]').focus()`, P);
  await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 }, P);
  await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 }, P);
  const m8 = await until(manualNow, (m) => m[B.tab] !== undefined, 3000);
  const p8 = await until(pair, (p) => near(p.b, m8[B.tab]), 3000);
  check('键盘：方向键把卡片手动挪 5°（B 从左 26.6° 到约左 32°），页面跟着', Math.abs(m8[B.tab] - -32) <= 1 && near(p8.b, m8[B.tab]), { m8, p8 });

  // 双击 A 的卡片：复位到自动，回到窗口 A 现在的方向（右半屏，右 26.6°）
  const cardA2 = (await ui()).find((x) => x.tab === A.tab);
  const xa = cardA2.x + cardA2.w / 2;
  const ya = cardA2.y + cardA2.h / 2;
  for (const n of [1, 2]) {
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: xa, y: ya, button: 'left', buttons: 1, clickCount: n }, P);
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: xa, y: ya, button: 'left', buttons: 0, clickCount: n }, P);
  }
  const m9 = await until(manualNow, (m) => m[A.tab] === undefined, 3000);
  const p9 = await until(pair, (p) => near(p.a, 26.6), 4000);
  check('双击卡片复位：手动位置删掉，回到窗口 A 此刻的方向（右 26.6°）；B 的手动位置还在', m9[A.tab] === undefined && m9[B.tab] !== undefined && near(p9.a, 26.6), { m9, p9 });

  // 「全部自动」：清空所有手动位置
  await c.eval(`document.getElementById('spatialAuto').click()`, P);
  const m10 = await until(manualNow, (m) => Object.keys(m).length === 0, 3000);
  const p10 = await wait2({ a: 26.6, b: -26.6 });
  check('「全部自动」：手动位置全部清掉，两路都回到按窗口的方向', Object.keys(m10).length === 0 && near(p10.a, 26.6) && near(p10.b, -26.6), { m10, p10 });

  // 只剩一路发声时：也按窗口方向定位（#294 第二轮：用户选的），窗口在正中时是正前 0°（声像节点在，不是直连）
  await W(`chrome.scripting.executeScript({ target: { tabId: ${B.tab} }, world: 'MAIN', func: () => { document.getElementById('a').pause(); return true; } })`);
  const solo = await until(audible, (ids) => ids.length === 1, 8000);
  const p11 = await until(pair, (p) => near(p.a, 26.6) && p.b === null, 4000);
  await W(`chrome.windows.update(${A.win}, { left: 400, top: 0 }).then(() => true)`);
  const c11 = await until(() => az(A.tab), (s) => near(s.az, 0), 4000);
  await W(`chrome.windows.update(${A.win}, { left: 0, top: 0 }).then(() => true)`);
  const l11 = await until(() => az(A.tab), (s) => near(s.az, -26.6), 4000);
  const one = await until(ui, (u) => u.length === 1 && /左 26.6°/.test(u[0].title), 4000);
  const line11 = await c.eval(`document.getElementById('spatialState').textContent`, P);
  check('只有一路在发声：按它的窗口定位，不再居中直连（右半屏右 26.6°，挪到正中是正前 0° 且声像节点在（只看分配的方位与节点在不在：不出声时音频时钟走得慢，平滑中的坐标不作判据），挪到左半屏左 26.6°），弹窗写已生效',
    solo.length === 1 && near(p11.a, 26.6) && p11.b === null && near(c11.az, 0) && c11.x !== null &&
    near(l11.az, -26.6) && one.length === 1 && /自动 · 窗口在主显示器/.test(one[0].title) && /✓/.test(line11),
    { solo, right: p11, center: c11, left: l11, card: one[0]?.title, line: line11 });
  // 截图 C：单路发声、窗口偏在左半屏时的方位区（空间音频那一节）
  if (shotDir) {
    await c.eval(`(() => { const d = document.getElementById('spatialDetails'); if (d.open) d.querySelector('summary').click(); return true; })()`, P);
    await sleep(300);
    const box = await c.eval(`(() => { const r = document.getElementById('spatial').closest('section').getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`, P);
    const { data } = await c.send('Page.captureScreenshot', { format: 'png', clip: { ...box, scale: 1 } }, P);
    writeFileSync(`${shotDir}/popup-single-window.png`, Buffer.from(data, 'base64'));
    console.log(`截图：${shotDir}/popup-single-window.png`);
  }
  const xs = one[0].x + one[0].w / 2;
  const ys = one[0].y + one[0].h / 2;
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: xs, y: ys, button: 'left', buttons: 1, clickCount: 1 }, P);
  for (let k = 1; k <= 6; k++) await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: xs + k * 10, y: ys, button: 'left', buttons: 1 }, P);
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: xs + 60, y: ys, button: 'left', buttons: 0, clickCount: 1 }, P);
  const m12 = await until(manualNow, (m) => m[A.tab] !== undefined, 3000);
  const p12 = await until(pair, (p) => near(p.a, m12[A.tab]), 4000);
  check('只有一路在发声：把它的卡片往右拖，手动位置覆盖窗口方向（从左 26.6° 到右边），页面跟过去',
    m12[A.tab] > 0 && near(p12.a, m12[A.tab]), { m12, after: p12 });
  const file2 = await shot('popup-drag-single.png');
  if (shotDir) console.log(`截图：${file1} ${file2}`);

  // 标签关掉：它的手动位置一起清掉
  await W(`chrome.tabs.remove(${A.tab}).then(() => true)`);
  const m13 = await until(manualNow, (m) => m[A.tab] === undefined, 3000);
  check('标签关掉后它的手动位置被清掉', m13[A.tab] === undefined, m13);
  void pop;
} catch (err) {
  check(`没有异常：${err?.message ?? err}`, false);
} finally {
  await stop();
  server.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);

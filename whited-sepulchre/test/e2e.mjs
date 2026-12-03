// 端到端：在 smoke 起的那个独立 Chrome 里，跑三连空格、图标三态、popup 加入/移除、种子、全屏
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { EXT_ID, SPACE, attachWorker, openPage, sleep } from './chrome.mjs';
import { loadShared } from './unit.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

// hosts：临时 profile 的 NativeMessagingHosts 目录（dir）、临时工作目录（work）和模拟 host 的清单（sim）。
// Chrome 每次连接都重新读清单，所以测试中途增删、改写这一个文件就能换成「没装」「装错」「旧版」的本机程序。
export async function e2e(c, worker, check, port, hosts) {
  let W = worker.eval;
  const attachWorkerAgain = async () => {
    const w = await attachWorker(c);
    if (w) W = w.eval;
    return w;
  };
  const url = (host, path = '/media') => `http://${host}:${port}${path}`;

  // —— 首次安装的种子：有本地 seed-settings.json 就用它的域名数，否则代码默认的 2 个（不打印域名本身） ——
  // 期望值取自扩展实际加载的 seed.js（构建产物），没有它就是代码默认的 2 个
  const expectHosts = existsSync(`${ROOT}seed.js`)
    ? (() => { const ctx = createContext({}); runInContext(readFileSync(`${ROOT}seed.js`, 'utf8'), ctx); return ctx.wsSeed.hosts.length; })()
    : 2;
  const seeded = await W(`chrome.storage.sync.get('tc.settings').then((o) => (o['tc.settings']?.hosts ?? []).length)`);
  check('首次安装用种子初始化设置', seeded === expectHosts, { hosts: seeded });

  // 把 smoke 前半段的旧标签关掉，免得干扰
  await W(`chrome.tabs.query({ url: 'http://127.0.0.1/*' }).then((ts) => chrome.tabs.remove(ts.map((t) => t.id)))`);

  const tabId = (u) => W(`chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === ${JSON.stringify(u)})?.id ?? -1)`);
  // 每个 frame 里每个 <video> 是否暂停：{ frameUrl: [paused...] }
  const videos = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id}, allFrames: true }, world: 'MAIN',
      func: () => [location.host, [...document.querySelectorAll('video')].map((v) => v.paused)] })
    .then((fs) => Object.fromEntries(fs.map((f) => f.result)))`);
  const pause = () => W(`chrome.storage.session.get('ws.pause').then((o) => o['ws.pause'] ?? null)`);
  // 既看代码打算设的状态，也看 Chrome 实际显示的标题（与图标一起设置）；两者一致才返回
  const icon = (id) => W(`(async () => {
      const want = iconLog.get(${id}) ?? null;
      const title = await chrome.action.getTitle(${id} === -1 ? {} : { tabId: ${id} });
      return want !== null && ICON_TITLE[want] === title ? want : 'mismatch:' + want + ':' + title;
    })()`);
  const settle = () => sleep(250);

  /* ---------- 站点补丁的注册：重复执行不报错，结果与设置一致 ---------- */
  // 回归：重载扩展后错误列表里出现 Uncaught (in promise) Error: Duplicate script ID 'tc-patch'。
  // 它来自两次同步交错（各自查询、各自注册）。串行链挡住了后台自己的交错，
  // 这里绕过串行链直接并发跑单次同步：单次同步自己就要经得起重复和交错。
  const settings0 = await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'])`);
  const patchMatches = () => W(`chrome.scripting.getRegisteredContentScripts({ ids: ['tc-patch'] })
    .then((r) => (r[0] ? [...(r[0].matches ?? [])].sort() : null))`);
  // 只写设置：同步由后台的 storage.onChanged 自己排
  const writeHosts = (hosts) => W(`chrome.storage.sync.set({ 'tc.settings': { ...${JSON.stringify(settings0)}, hosts: ${JSON.stringify(hosts)} } })`);
  // 写设置后再排一次同步并等它跑完：返回时注册表已经反映这份设置
  const setHosts = async (hosts) => { await writeHosts(hosts); await W(`syncPatchScript()`); };
  const syncThrice = () => W(`Promise.allSettled([syncPatchScriptOnce(), syncPatchScriptOnce(), syncPatchScriptOnce()])
    .then((rs) => rs.map((r) => (r.status === 'fulfilled' ? 'ok' : String(r.reason?.message ?? r.reason))))`);
  const allOk = (rs) => rs.length === 3 && rs.every((r) => r === 'ok');
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const waitMatches = async (want) => {
    let got = await patchMatches();
    for (let i = 0; i < 40 && !same(got, want); i++) { await sleep(50); got = await patchMatches(); }
    return got;
  };
  const dropPatch = () => W(`chrome.scripting.unregisterContentScripts({ ids: ['tc-patch'] }).catch(() => undefined)`);
  // 别处抢先注册一份域名过时的条目（其余字段与后台注册的相同），不等它登记完就跑一轮同步
  const raceStale = () => W(`(async () => {
      const text = (p) => p.then(() => 'ok', (e) => String(e?.message ?? e));
      const other = text(chrome.scripting.registerContentScripts([{ id: 'tc-patch', matches: ['*://*.stale.test/*'], js: ['patch.js'],
        runAt: 'document_start', allFrames: false, world: 'MAIN', persistAcrossSessions: true }]));
      const mine = text(syncPatchScriptOnce());
      return { other: await other, mine: await mine };
    })()`);
  const P1 = ['*://*.p1.test/*'];
  const P2 = ['*://*.p2.test/*'];
  const matches0 = await patchMatches();

  await setHosts(['p1.test']);
  const again = await syncThrice();
  const m1 = await patchMatches();
  check('站点补丁：已注册时同一时刻重复同步三次，都不报 Duplicate script ID，条目与设置一致',
    allOk(again) && same(m1, P1), { again, matches: m1 });

  await dropPatch();
  const fresh = await syncThrice();
  const m2 = await patchMatches();
  check('站点补丁：未注册时同一时刻重复同步三次，都成功，留下一份与设置一致的条目',
    allOk(fresh) && same(m2, P1), { fresh, matches: m2 });

  // 正在登记的条目查询看不到，注册却撞上 Duplicate：这一轮要把它更新成设置里的域名
  await dropPatch();
  const raced = await raceStale();
  const m3 = await patchMatches();
  check('站点补丁：撞上别处刚注册的过时条目时改为更新，条目与设置一致',
    raced.other === 'ok' && raced.mine === 'ok' && same(m3, P1), { raced, matches: m3 });

  // 只改设置，不手动排同步：后台自己同步，之后打开的页面按新域名注入
  // （patch.js 把 Document.prototype.hasFocus 换成自己的函数；页面没开到目标域名时记 null）
  await writeHosts(['p2.test']);
  const m4 = await waitMatches(P2);
  const patched = async (host) => {
    const pg = await openPage(c, url(host, '/blank'));
    const on = await c.eval(`location.hostname === ${JSON.stringify(host)}
      ? !/native code/.test(Document.prototype.hasFocus.toString()) : null`, pg.sessionId);
    await c.send('Target.closeTarget', { targetId: pg.targetId });
    return on;
  };
  const inj = { p1: await patched('p1.test'), p2: await patched('p2.test') };
  check('站点补丁：改设置后后台自己同步，新域名的页面被注入、旧域名不再注入',
    same(m4, P2) && inj.p2 === true && inj.p1 === false, { matches: m4, inj });

  // 清空域名：后台自己的那一轮和这里的三次并发执行
  await writeHosts([]);
  const emptied = await syncThrice();
  const gone = await waitMatches(null);
  const emptyAgain = await syncThrice();
  check('站点补丁：域名清空后条目被注销，同时和之后的重复同步都不报错',
    allOk(emptied) && gone === null && allOk(emptyAgain) && (await patchMatches()) === null, { emptied, gone, emptyAgain });

  // 域名为空时别处正在登记一份条目：查询看不到它，这一轮也要把它注销掉
  const racedEmpty = await raceStale();
  const m5 = await patchMatches();
  check('站点补丁：域名为空时撞上别处正在登记的条目，也把它注销', racedEmpty.mine === 'ok' && m5 === null, { raced: racedEmpty, matches: m5 });

  // 还原设置，后面的测试从安装时的状态继续（不打印域名本身；种子里没有域名时前后都是 null）
  await W(`chrome.storage.sync.set({ 'tc.settings': ${JSON.stringify(settings0)} }).then(() => syncPatchScript())`);
  const back = await patchMatches();
  check('站点补丁：还原设置后条目回到安装时的样子', same(back, matches0),
    { before: matches0?.length ?? null, after: back?.length ?? null });

  /* ---------- 三连空格：全局暂停 / 恢复 ---------- */
  const A = await openPage(c, url('a.test'));
  const B = await openPage(c, url('b.test', '/media/frame'));
  const C = await openPage(c, url('c.test'));
  await sleep(1500);
  const [ia, ib, ic] = [await tabId(url('a.test')), await tabId(url('b.test', '/media/frame')), await tabId(url('c.test'))];
  // C 的视频先被“手动”暂停：进入全局暂停前就停着的，恢复时不应被放起来
  await c.eval(`document.getElementById('v').pause()`, C.sessionId);
  const before = { a: await videos(ia), b: await videos(ib), c: await videos(ic) };
  check('准备：A、B 及其跨域 iframe 的视频在播，C 已手动暂停',
    before.a['a.test:' + port]?.[0] === false && before.b['b.test:' + port]?.[0] === false &&
    before.b['other.test:' + port]?.[0] === false && before.c['c.test:' + port]?.[0] === true, before);

  const triple = async (sessionId, key = SPACE) => { for (let i = 0; i < 3; i++) { await c.key(sessionId, key); await sleep(60); } };

  // 页面脚本合成的三连空格 / 三连 Esc：isTrusted 为 false，都不生效
  await c.eval(`(() => { for (let i = 0; i < 3; i++) {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
    } })()`, A.sessionId);
  await settle();
  check('页面合成的三连空格不触发全局暂停', (await pause())?.paused !== true && (await videos(ia))['a.test:' + port]?.[0] === false,
    await pause());

  // 在输入框里打三个空格：不触发
  await c.eval(`document.getElementById('t').focus()`, A.sessionId);
  await triple(A.sessionId);
  await settle();
  check('输入框里连按三次空格不触发', (await pause())?.paused !== true, await pause());
  await c.eval(`document.activeElement.blur()`, A.sessionId);

  await triple(A.sessionId);
  await sleep(600);
  const p1 = await pause();
  const toggles = JSON.parse(await c.eval('JSON.stringify(window.__toggles ?? [])', A.sessionId));
  check('第三下空格不交给页面：播放器只切了前两下（停→播），没在扫描前再停一次',
    toggles.length === 2 && toggles[1] === 'playing', toggles);
  const mid = { a: await videos(ia), b: await videos(ib), c: await videos(ic) };
  check('三连空格：所有标签（含跨域 iframe）在播的媒体都暂停',
    p1?.paused === true && p1.count === 3 &&
    mid.a['a.test:' + port]?.[0] === true && mid.b['b.test:' + port]?.[0] === true && mid.b['other.test:' + port]?.[0] === true,
    { count: p1?.count, mid });
  await sleep(150);
  check('暂停中图标为静音样式（全局与当前标签）', (await icon(-1)) === 'muted' && (await icon(ic)) === 'muted',
    { global: await icon(-1), active: await icon(ic) });

  // 暂停状态在 service worker 重启后仍在（存在 chrome.storage.session）：真的把 worker 停掉
  const tokenBefore = p1?.token;
  await c.send('ServiceWorker.enable', {}, A.sessionId);
  await c.send('ServiceWorker.stopAllWorkers', {}, A.sessionId);
  await sleep(400);
  const stopped = !(await c.send('Target.getTargets')).targetInfos.some((t) => t.targetId === worker.info.targetId);

  await triple(B.sessionId);   // 消息唤醒新的 worker，它从 storage.session 读回 token
  await sleep(1000);
  const w2 = await attachWorkerAgain();
  const p2 = await pause();
  const after = { a: await videos(ia), b: await videos(ib), c: await videos(ic) };
  check('再三连空格：只恢复被暂停的那些，手动暂停的 C 保持暂停',
    p2?.paused === false && after.a['a.test:' + port]?.[0] === false && after.b['b.test:' + port]?.[0] === false &&
    after.b['other.test:' + port]?.[0] === false && after.c['c.test:' + port]?.[0] === true, { count: p2?.count, after });
  check('service worker 停掉重启后，暂停状态仍在并能正确恢复', stopped && Boolean(tokenBefore) && p2?.count === 3, { stopped, count: p2?.count });
  void w2;

  /* ---------- popup：加入 / 移除当前域名，图标跟着变 ---------- */
  // 把 A 设为活动标签，再在同一窗口开一个不活动的 popup.html 标签：popup 的“当前标签”就是 A
  const winA = await W(`chrome.tabs.get(${ia}).then((t) => chrome.tabs.update(t.id, { active: true }).then(() => t.windowId))`);
  await sleep(200);
  check('切换标签后刷新图标：不在列表中为普通样式', (await icon(ia)) === 'normal', await icon(ia));
  await W(`chrome.tabs.create({ windowId: ${winA}, url: chrome.runtime.getURL('popup.html'), active: false })`);
  let popup = null;
  for (let i = 0; i < 40 && !popup; i++) {
    const { targetInfos } = await c.send('Target.getTargets');
    popup = targetInfos.find((t) => t.type === 'page' && t.url === `chrome-extension://${EXT_ID}/popup.html`);
    if (!popup) await sleep(100);
  }
  const { sessionId: P } = await c.send('Target.attachToTarget', { targetId: popup.targetId, flatten: true });
  await sleep(500);
  const ui = () => c.eval(`JSON.stringify({
      add: document.getElementById('siteAdd').hidden ? null : document.getElementById('siteAdd').textContent,
      state: document.getElementById('siteState').textContent,
      remove: !document.getElementById('siteRemove').hidden,
      pause: document.getElementById('pauseState').textContent })`, P).then(JSON.parse);
  const u0 = await ui();
  check('popup：不在列表中时显示“把 a.test 加入列表”', u0.add === '把 a.test 加入列表' && !u0.remove, u0);
  await c.eval(`document.getElementById('siteAdd').click()`, P);
  await sleep(400);
  const u1 = await ui();
  const listed = await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'].hosts.includes('a.test'))`);
  check('popup：点加入后写入列表、显示“已在列表中”和移除按钮', listed && u1.add === null && u1.remove && u1.state.includes('已在列表中'), u1);
  check('加入后图标立即变为“列表内”样式', (await icon(ia)) === 'listed', await icon(ia));

  // 静音优先于列表内：用 popup 的按钮进入暂停
  await c.eval(`document.getElementById('pauseToggle').click()`, P);
  await sleep(600);
  const u2 = await ui();
  check('popup 暂停按钮：进入暂停、显示暂停中，列表内的标签图标也变静音',
    (await pause())?.paused === true && u2.pause.startsWith('暂停中') && (await icon(ia)) === 'muted', { ui: u2.pause, icon: await icon(ia) });
  await c.eval(`document.getElementById('pauseToggle').click()`, P);
  await sleep(600);
  check('popup 恢复按钮：退出暂停，图标回到列表内', (await pause())?.paused === false && (await icon(ia)) === 'listed',
    { ui: (await ui()).pause, icon: await icon(ia) });

  await c.eval(`document.getElementById('siteRemove').click()`, P);
  await sleep(400);
  const u3 = await ui();
  check('popup：移除后回到“加入”按钮，图标回到普通', u3.add === '把 a.test 加入列表' && (await icon(ia)) === 'normal', { u3, icon: await icon(ia) });

  // 标签 URL 变化也会刷新：把 A 导航到列表里的域名（先加 b.test 进列表）
  await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], hosts: [...o['tc.settings'].hosts, 'b.test'] } }))`);
  await sleep(500);   // 让设置变化引起的刷新先跑完，下面的变化只能来自 URL 变化
  const beforeNav = await icon(ia);
  await c.send('Page.navigate', { url: url('www.b.test') }, A.sessionId);
  await sleep(700);
  check('标签 URL 变化后刷新图标（www.b.test 命中 b.test）', beforeNav === 'normal' && (await icon(ia)) === 'listed', { beforeNav, after: await icon(ia) });

  /* ---------- 三连 Esc 与窗口全屏（关闭模式、折叠模式各一次） ---------- */
  const EscKey = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  const escRun = async (mode, tag) => {
    await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], escScope: 'current', mode: '${mode}' } }))`);
    const xu = url(`${tag}.test`);
    const winId = await W(`chrome.windows.create({ url: [${JSON.stringify(xu)}, ${JSON.stringify(url('y.test'))}] }).then((w) => w.id)`);
    await sleep(1200);
    await W(`chrome.windows.update(${winId}, { state: 'fullscreen' })`);
    await sleep(500);
    const { targetInfos } = await c.send('Target.getTargets');
    const xt = targetInfos.find((t) => t.url === xu);
    const { sessionId: X } = await c.send('Target.attachToTarget', { targetId: xt.targetId, flatten: true });
    await W(`chrome.tabs.query({ windowId: ${winId} }).then((ts) => chrome.tabs.update(ts.find((t) => t.url.includes('${tag}.test')).id, { active: true }))`);
    const st0 = await W(`chrome.windows.get(${winId}).then((w) => w.state)`);
    // 像人手一样按三次：按下后 120ms 松开。松开发给按下时的那个页面；
    // 如果那时页面已经被关掉，松开就送不到（macOS 上切到别的标签时也一样会丢，见 NOTES.md）
    let lostUp = false;
    for (let i = 0; i < 3; i++) {
      await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...EscKey }, X);
      await sleep(120);
      try { await c.send('Input.dispatchKeyEvent', { type: 'keyUp', ...EscKey }, X); } catch { lostUp = true; }
      await sleep(100);
    }
    // 1.65 s：越过 Chrome 长按 Esc 的 1.5 秒，早于兜底恢复的 1.9 秒，所以这里看到的是修复本身的效果
    await sleep(1650);
    const st1 = await W(`chrome.windows.get(${winId}, { populate: true }).then(async (w) => ({ state: w.state,
        tabs: w.tabs.map((t) => ({ u: t.url || t.pendingUrl, g: t.groupId, active: t.active })),
        collapsed: (await chrome.tabGroups.query({ windowId: w.id })).map((g) => g.collapsed) }))`);
    await W(`chrome.windows.remove(${winId})`);
    return { st0, st1, lostUp, X };
  };

  const close = await escRun('close', 'x');
  check('关闭模式：三连 Esc 关掉 x.test 后窗口仍保持全屏（1.65 s，兜底尚未介入）',
    close.st0 === 'fullscreen' && close.st1.state === 'fullscreen' && !close.st1.tabs.some((t) => t.u.includes('x.test')),
    { st0: close.st0, state: close.st1.state, lostUp: close.lostUp });

  const fold = await escRun('collapse', 'z');
  const zTab = fold.st1.tabs.find((t) => t.u.includes('z.test'));
  check('折叠模式：三连 Esc 折叠 z.test 并切走后窗口仍保持全屏（1.65 s，兜底尚未介入）',
    fold.st0 === 'fullscreen' && fold.st1.state === 'fullscreen' && zTab && zTab.g !== -1 && !zTab.active &&
    fold.st1.collapsed.includes(true), { st0: fold.st0, st1: fold.st1 });

  // 页面脚本合成的三连 Esc：isTrusted 为 false，不关标签（关闭模式下，真按键会把它关掉）
  await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], escScope: 'current', mode: 'close' } }))`);
  const synthUrl = url('s.test');
  const S = await openPage(c, synthUrl);
  await c.eval(`(() => { for (let i = 0; i < 3; i++) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
    } })()`, S.sessionId);
  await sleep(600);
  const still = await W(`chrome.tabs.query({}).then((ts) => ts.some((t) => t.url === ${JSON.stringify(synthUrl)}))`);
  const result = still ? await c.eval('document.documentElement.dataset.tcResult ?? null', S.sessionId) : 'tab-closed';
  check('页面合成的三连 Esc 不触发关闭', still === true && result === null, { still, result });

  /* ---------- 按标签页定位的空间音频 ---------- */
  const shared = loadShared();
  const spatial = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id} }, world: 'MAIN',
      func: () => (typeof window.__wsSpatial === 'function' ? window.__wsSpatial() : null) })
    .then((fs) => fs[0]?.result ?? null)`);
  const loud = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id} }, world: 'MAIN',
      func: () => (typeof window.__wsLoud === 'function' ? window.__wsLoud() : null) })
    .then((fs) => fs[0]?.result ?? null)`);
  // 后台发给标签页的正是这一条（content 再转给页面），所以直接发等于跳过分配那一步
  const place = (id, on, az) => W(`chrome.tabs.sendMessage(${id}, { type: 'ws-place', on: ${on}, az: ${az}, el: 0 })`);
  const setSpatialSetting = (v) => W(`chrome.storage.sync.get('tc.settings')
    .then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], spatial: ${v} } }))`);
  // 后台按标签 index 排序（跨窗口时再按窗口）分配，测试用同一套排序算期望值
  const audibleIds = () => W(`chrome.tabs.query({ audible: true }).then((ts) => ts.filter((t) => t.id !== undefined)
      .sort((a, b) => (a.index - b.index) || (a.windowId - b.windowId)).map((t) => t.id))`);
  const brief = (s) => (s ? { on: s.on, az: s.az, n: s.panners.length } : null);
  // 期望的方位：从浏览器读窗口、显示器、设置和手动位置，用 shared.js 的 spatialPlan 算（与后台读取的那段代码无关）
  const expectedAz = async (ids) => {
    const raw = await W(`Promise.all([chrome.windows.getAll(), chrome.system.display.getInfo(), chrome.tabs.query({}),
        chrome.storage.sync.get('tc.settings'), chrome.storage.session.get('ws.spatialManual')])
      .then(([ws, ds, ts, s, m]) => ({
        ws: ws.map((w) => ({ id: w.id, state: w.state, left: w.left, top: w.top, width: w.width, height: w.height })),
        ds: ds.map((d) => ({ id: d.id, name: d.name, isPrimary: d.isPrimary, bounds: d.bounds })),
        ts: ts.map((t) => ({ id: t.id, windowId: t.windowId, index: t.index })),
        ref: s['tc.settings']?.spatialRef ?? '', manual: m['ws.spatialManual'] ?? {} }))`);
    const windows = {};
    for (const w of raw.ws) if (w.state !== 'minimized') windows[w.id] = { left: w.left, top: w.top, width: w.width, height: w.height };
    const tabs = ids.map((id) => raw.ts.find((t) => t.id === id));
    return [...shared.spatialPlan({ enabled: true, tabs, windows, displays: raw.ds, refId: raw.ref, manual: shared.parseManual(raw.manual) })]
      .map((p) => p.az);
  };

  // 先把开关关掉：后台这时不会再给谁发方位，下面手动摆的位置不会被它盖掉
  await setSpatialSetting(false);
  await sleep(800);
  const beforeOff = await audibleIds();
  const offState = [];
  for (const id of beforeOff) offState.push(brief(await spatial(id)));
  check('设置里关掉空间音频：正在发声的标签页也回到直连（on: false）',
    beforeOff.length >= 2 && offState.every((s) => s && s.on === false && s.n === 0), { beforeOff, offState });

  // 位置那几项用一个同源 <audio> 的页面：media 页的视频跨域取音频流，进不了音频图。
  // 这个标签页自己开：先给它的 session 打开 WebAudio 域，再看扩展建出来的音频图。
  // 域打开之前创建的节点不会补发事件，所以要赶在导航之前打开（这样连限幅器都看得见）。
  const { targetId: fTarget } = await c.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: FS } = await c.send('Target.attachToTarget', { targetId: fTarget, flatten: true });
  await c.send('Page.enable', {}, FS);
  await c.send('WebAudio.enable', {}, FS);
  const graphFrom = c.events.length;
  await c.send('Page.navigate', { url: url('f.test', '/') }, FS);
  for (let i = 0; i < 60; i++) {
    if (await c.eval('document.readyState', FS) === 'complete') break;
    await sleep(100);
  }
  const D = await openPage(c, url('d.test'));
  const E = await openPage(c, url('e.test'));
  await sleep(1600);

  const [idF, idD, idE] = [await tabId(url('f.test', '/')), await tabId(url('d.test')), await tabId(url('e.test'))];
  const audible = await audibleIds();
  check('空间音频：headless 里真实播放的标签页被 Chrome 算作 audible（后面几项的判据）',
    audible.includes(idF) && audible.includes(idD) && audible.includes(idE), { audible, idF, idD, idE });

  // WebAudio 域看到的是浏览器自己认的图：节点建了没有、谁连到谁，不是页面自己报的
  const graph = (from) => {
    const type = new Map();
    const edges = [];
    for (const e of c.events.slice(from)) {
      if (e.sessionId !== FS || typeof e.method !== 'string') continue;
      if (e.method === 'WebAudio.audioNodeCreated') type.set(e.params.node.nodeId, e.params.node.nodeType);
      if (e.method === 'WebAudio.nodesConnected') edges.push([e.params.sourceId, e.params.destinationId]);
    }
    return { type, edges };
  };

  const g0 = graph(graphFrom);
  const limiterId = [...g0.type.keys()].find((id) => g0.type.get(id) === 'DynamicsCompressor');
  const gainIds = new Set([...g0.type.keys()].filter((id) => g0.type.get(id) === 'Gain'));
  const hasPanner = (g) => [...g.type.values()].includes('Panner');
  check('音频图（浏览器视角）：媒体接进来时是 gain 直连限幅器，没有 panner',
    Boolean(limiterId) && g0.edges.some(([s, d]) => d === limiterId && gainIds.has(s)) && !hasPanner(g0),
    { types: [...g0.type.values()], edges: g0.edges, limiter: Boolean(limiterId) });

  const idle = await spatial(idF);
  check('空间音频：没收到方位时不建 panner（直连），媒体已经在音频图里',
    idle?.on === false && idle.panners.length === 0 && (await loud(idF))?.media >= 1,
    { spatial: brief(idle), media: (await loud(idF))?.media });

  const markOn = c.events.length;
  await place(idF, true, -45);
  await sleep(400);   // setTargetAtTime 的过渡（时间常数 0.05 秒）
  const g1 = graph(markOn);
  const pannerId = [...g1.type.keys()].find((id) => g1.type.get(id) === 'Panner');
  const intoPanner = g1.edges.filter(([, d]) => d === pannerId);
  const outOfPanner = g1.edges.filter(([s]) => s === pannerId);
  check('place(on: true)：音频图里出现 PannerNode，串在 gain 与限幅器之间（浏览器视角的连边）',
    Boolean(pannerId) && intoPanner.some(([s]) => gainIds.has(s)) &&
    outOfPanner.some(([, d]) => d === limiterId),
    { panner: Boolean(pannerId), into: intoPanner, out: outOfPanner, limiter: Boolean(limiterId) });

  const atLeft = await spatial(idF);
  const l0 = atLeft?.panners[0];
  check('place(on: true)：声像节点是 HRTF、单声道输入、无距离衰减（页面侧的参数）',
    atLeft?.on === true && atLeft.az === -45 && atLeft.panners.length >= 1 &&
    atLeft.panners.every((p) => p.panningModel === 'HRTF' && p.channelCount === 1 &&
      p.channelCountMode === 'explicit' && p.rolloffFactor === 0),
    { ...brief(atLeft), p: l0 });
  check('方位在左前方：az=-45 时 x≈-0.707、y=0、z≈-0.707（-Z 是正前）',
    Boolean(l0) && Math.abs(l0.x + Math.SQRT1_2) < 0.02 && Math.abs(l0.y) < 0.02 && Math.abs(l0.z + Math.SQRT1_2) < 0.02, l0);

  const markMove = c.events.length;
  await place(idF, true, 60);
  await sleep(400);
  const atRight = await spatial(idF);
  const r0 = atRight?.panners[0];
  const g2 = graph(markMove);
  check('换到右前方：位置平滑移动到 az=60（x≈+0.866、z≈-0.5），不重建节点',
    atRight?.az === 60 && Boolean(r0) && Math.abs(r0.x - Math.cos(Math.PI / 6)) < 0.02 &&
    Math.abs(r0.z + 0.5) < 0.02 && !hasPanner(g2), r0);

  const markOff = c.events.length;
  await place(idF, false, 0);
  await sleep(300);
  const g3 = graph(markOff);
  const off = await spatial(idF);
  const loudOff = await loud(idF);
  check('place(on: false)：gain 重新直连限幅器（浏览器视角里又能看到这条边，不再有连进 panner 的边）',
    g3.edges.some(([s, d]) => d === limiterId && gainIds.has(s)) && !g3.edges.some(([, d]) => d === pannerId),
    { edges: g3.edges });
  check('place(on: false)：声像节点被拆掉、方位清零，媒体仍留在音频图里',
    off?.on === false && off.az === 0 && off.panners.length === 0 &&
    (loudOff?.media ?? 0) >= 1 && Number.isFinite(loudOff?.db),
    { off: brief(off), media: loudOff?.media, db: loudOff?.db });

  // 打开开关：后台按可听集合重新分配，方位应与方位分配函数一致
  await setSpatialSetting(true);
  await sleep(900);
  const got = [];
  for (const id of audible) got.push(brief(await spatial(id)));
  const wantAz = await expectedAz(audible);
  check('空间音频：可听标签按所在窗口的方向拿到方位（同一窗口按 index 拉开），与 spatialPlan 一致',
    got.every((g, i) => g && g.on === true && g.az === wantAz[i]),
    { audible, wantAz, got });
  check('两路以上同时发声时方位互不相同（分居左右，不只是都在正前）',
    new Set(got.map((g) => g?.az)).size === got.length && got.filter((g) => g?.az !== 0).length >= 2,
    got.map((g) => g?.az));

  // 停掉一路：它回到直连，剩下的按当前可听集合重排。
  // Chrome 把「刚才响过」也算作发声，暂停后要约 2.5 秒 audible 才回落，这里轮询等够
  await c.eval(`document.getElementById('v').pause()`, E.sessionId);
  let eGone = false;
  for (let i = 0; i < 24 && !eGone; i++) {
    await sleep(250);
    eGone = !(await audibleIds()).includes(idE);
  }
  await sleep(500);   // 让后台这次重算的消息落地
  const [atD, atE] = [await spatial(idD), await spatial(idE)];
  check('一个标签页停止发声：它回到直连，其余标签的方位随之重算',
    eGone && atE?.on === false && atE.panners.length === 0 && atD?.on === true,
    { eGone, d: brief(atD), e: brief(atE) });

  // popup 的开关：勾选立刻写进 storage；「保存」不能把它按默认值重新打开
  await c.eval(`document.getElementById('spatial').click()`, P);
  await sleep(400);
  const [uiSpatial, storedSpatial] = [
    await c.eval(`document.getElementById('spatial').checked`, P),
    await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'].spatial)`),
  ];
  check('popup 开关：勾选状态立刻写进 tc.settings', uiSpatial === storedSpatial, { ui: uiSpatial, stored: storedSpatial });

  await c.eval(`if (document.getElementById('spatial').checked) document.getElementById('spatial').click()`, P);
  await sleep(300);
  await c.eval(`document.getElementById('save').click()`, P);
  await sleep(500);
  const saved = await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'])`);
  check('popup 的「保存」不会把空间音频开关按默认值（开）重置回去', saved.spatial === false, { spatial: saved.spatial });

  await setSpatialSetting(true);
  await sleep(300);

  /* ---------- 头部追踪：注入姿态 -> AudioListener ---------- */
  const poseMsg = (id, q, t = 0) => W(`chrome.tabs.sendMessage(${id}, { type: 'ws-pose', q: ${JSON.stringify(q)}, t: ${t} })`);
  const head = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id} }, world: 'MAIN',
      func: () => (typeof window.__wsHead === 'function' ? window.__wsHead() : null) })
    .then((fs) => fs[0]?.result ?? null)`);
  const nearVec = (v, want, eps = 0.02) =>
    Array.isArray(v) && v.length === 3 && v.every((x, i) => Math.abs(x - want[i]) <= eps);
  const half = Math.SQRT1_2;

  const h0 = await head(idF);
  check('头部追踪：__wsHead 存在，有媒体的标签页里 AudioContext 已建好', Boolean(h0) && h0.hasCtx === true, h0);

  await poseMsg(idF, [half, 0, half, 0], 1.25);
  await sleep(350);
  const hYaw = await head(idF);
  check('头部姿态：q=绕 +Y 90° 时 listener.forward≈(-1,0,0)、up≈(0,1,0)（-Z 前、+Y 上）',
    Boolean(hYaw) && hYaw.frames > (h0?.frames ?? 0) && nearVec(hYaw.forward, [-1, 0, 0]) && nearVec(hYaw.up, [0, 1, 0]),
    hYaw);

  const q45 = Math.PI / 4;
  await poseMsg(idF, [Math.cos(q45 / 2), 0, Math.sin(q45 / 2), 0], 1.5);
  await sleep(350);
  const h45 = await head(idF);
  check('头部姿态：换到绕 +Y 45° 后 forward≈(-0.707,0,-0.707)，位置平滑过渡',
    Boolean(h45) && nearVec(h45.forward, [-Math.SQRT1_2, 0, -Math.SQRT1_2]) && nearVec(h45.up, [0, 1, 0]),
    h45);

  await poseMsg(idF, null, 0);
  await sleep(350);
  const hReset = await head(idF);
  check('头部姿态：q:null 把 listener 复位到 forward=(0,0,-1)、up=(0,1,0)',
    Boolean(hReset) && hReset.q === null && nearVec(hReset.forward, [0, 0, -1]) && nearVec(hReset.up, [0, 1, 0]),
    hReset);

  // 没有 AudioContext 的页面：姿态只被记住，不为它创建 context
  await openPage(c, url('g.test', '/blank'));
  await sleep(800);
  const idG = await tabId(url('g.test', '/blank'));
  const gh0 = await head(idG);
  await poseMsg(idG, [half, 0, half, 0], 2);
  await sleep(250);
  const gh1 = await head(idG);
  check('头部姿态：没有 AudioContext 的页面不建 context，只记住最近一帧',
    Boolean(gh0) && Boolean(gh1) && gh0.hasCtx === false && gh1.hasCtx === false &&
    gh1.frames > gh0.frames && gh1.forward === null && gh1.q !== null,
    { before: gh0, after: gh1 });

  // —— 整条链路：native host -> Native Messaging -> service worker -> content -> main-core ——
  // 弹窗里用户看得到的：状态行在不在、写了什么、有没有「重新检测」按钮、诊断行。
  // 看的是有没有真的排进版面，不是 hidden 属性：样式可能把带 hidden 的元素照样显示出来
  const headUi = () => c.eval(`(() => {
      if (!document.getElementById('headDetails').open) document.querySelector('#headDetails > summary').click();
      const seen = (id) => document.getElementById(id).getClientRects().length > 0;
      const text = (id) => (seen(id) ? document.getElementById(id).textContent : '');
      return JSON.stringify({ shown: seen('headRow'), text: text('headReason'), short: text('headState'), rate: text('headRate'), retry: seen('headRetry'), diag: text('headDiag') });
    })()`, P).then(JSON.parse);
  // 后台回给弹窗的状态：从弹窗页面发弹窗自己每秒发的那条消息
  const headState = () => c.eval(`chrome.runtime.sendMessage({ type: 'head-status' })`, P);
  const until = async (read, ok, ms = 8000) => {
    const end = Date.now() + ms;
    let v = await read();
    while (!ok(v) && Date.now() < end) { await sleep(150); v = await read(); }
    return v;
  };
  // 先等后台到这个状态，再等弹窗（每秒问一次）画出来。状态换了的话，弹窗上的字也得换过才算数：
  // 上一个状态留下的那行字同样带着「重新检测」按钮，不能拿它当成新状态的显示
  let seen = { state: 'off', text: '' };
  const seeHead = async (state, uiOk, ms = 8000) => {
    const st = await until(headState, (s) => s?.state === state, ms);
    const fresh = (u) => uiOk(u) && (state === seen.state || u.text !== seen.text);
    const ui = await until(headUi, fresh, 3000);
    const ok = st?.state === state && fresh(ui);
    seen = { state, text: ui.text };
    return { st, ui, ok };
  };
  const shownHz = (u) => Number(/(\d+) Hz/.exec(u.rate)?.[1] ?? Number.NaN);
  // 模拟源 40 Hz：弹窗上的数字是后台数出来的最近 1 秒帧数
  const working = (u) => u.short.includes('✓') && !u.retry && shownHz(u) >= 20 && shownHz(u) <= 70;
  // 卡住的状态：有「重新检测」按钮，不说工作中，并且那句话说的是这一种故障和它该做的事（says）
  const stuck = (says) => (u) => u.shown && u.retry && says.test(u.text) && !/工作中/.test(u.text);
  const SAYS = {
    noHost: /没有找到本机程序.*install\.sh/,
    forbidden: /登记里没有这个扩展.*install\.sh/,
    failed: /没有正常启动.*install\.sh/,
    needsAuth: /等待系统授权.*允许/,
    denied: /没有允许.*系统设置/,
    unavailable: /读不到耳机运动数据.*AirPods.*戴上/,
    noPods: /没有检测到 AirPods.*戴上/,
  };

  // 本机程序每被拉起一次，就往这个文件里记一行：数的是「启动过几次」，不只是最后还剩几个进程
  const launchLog = join(hosts.work, 'host-launches.log');
  writeFileSync(launchLog, '');
  const launches = () => readFileSync(launchLog, 'utf8').split('\n').filter(Boolean).length;
  const counted = (name, run) => {
    const p = join(hosts.work, name);
    writeFileSync(p, `#!/bin/sh\necho "${name}" >> "${launchLog}"\n${run}\n`, { mode: 0o755 });
    return p;
  };
  const simCounted = counted('sim-host.sh', `exec "${process.execPath}" "${ROOT}tools/sim-pose.mjs" "$@"`);
  const manifest = join(hosts.dir, `${hosts.sim.name}.json`);
  const putHost = (over = {}) => writeFileSync(manifest, JSON.stringify({ ...hosts.sim, path: simCounted, ...over }, null, 2));
  const dropHost = () => rmSync(manifest, { force: true });
  const clickRetry = () => c.eval(`document.getElementById('headRetry').click()`, P);
  // 点开关，并等这次改动存完（存的时候开关是禁用的，这期间再点会被忽略）
  const toggleHead = async () => {
    const was = await c.eval(`document.getElementById('headTracking').checked`, P);
    await c.eval(`document.getElementById('headTracking').click()`, P);
    return until(() => c.eval(`(() => { const b = document.getElementById('headTracking'); return !b.disabled && b.checked !== ${was}; })()`, P), Boolean, 5000);
  };
  const POPUP_URL = `chrome-extension://${EXT_ID}/popup.html`;
  // 把弹窗那个标签页换成 url：等到确实是新文档、并且加载完
  const gotoInPopupTab = async (url) => {
    await c.eval(`(() => { window.__wsOldDoc = true; })()`, P);
    await c.send('Page.navigate', { url }, P);
    return until(async () => {
      try {
        return await c.eval(`typeof window.__wsOldDoc === 'undefined' && document.readyState === 'complete' && location.href === ${JSON.stringify(url)}`, P);
      } catch { return false; }   // 导航中，旧的执行环境没了
    }, Boolean, 8000);
  };
  // 关掉弹窗再打开：popup.html 的初始化从头跑一遍。设置开着时，等到它打开时发的那一次询问有了回复、状态行画出来
  const reopenPopup = async (expectRow = true) => {
    const loaded = await gotoInPopupTab(POPUP_URL);
    const row = expectRow ? (await until(headUi, (u) => u.shown, 5000)).shown : true;
    return loaded && row;
  };
  // 经后台现有的端口给模拟 host 发命令帧（真实的 Native Messaging 往返），让它改报状态或发坏帧
  const toHost = (frame) => W(`poseConn.port.postMessage(${JSON.stringify(frame)})`);
  // f.test 页面里的姿态快照，直接问页面：后台被停掉的时候也读得到
  const pageHead = () => c.eval(`JSON.stringify(window.__wsHead ? window.__wsHead() : null)`, FS).then(JSON.parse);
  // 这个测试浏览器拉起的模拟 host 的进程号：Chrome 把调用方 origin 作为参数传给 host，
  // 按「本仓库的 sim-pose.mjs + 这个扩展的 origin」认，别处手工启动的模拟 host 不算
  const hostPattern = `${ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}tools/sim-pose\\.mjs.* chrome-extension://${EXT_ID}/`;
  const hostPids = () => {
    try {
      return execFileSync('pgrep', ['-f', hostPattern], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();
    } catch (err) {
      if (err.status === 1) return [];   // 一个都没有时 pgrep 以 1 退出；别的退出码是真的出错
      throw err;
    }
  };

  const htOff = await c.eval(`document.getElementById('headTracking').checked`, P);
  const htStored = await W(`chrome.storage.sync.get('tc.settings').then((o) => parseSettings(o['tc.settings']).headTracking)`);
  const [uiOff, stOff] = [await headUi(), await headState()];
  check('头部追踪默认关：popup 复选框与解析后的设置都是 false，不显示状态行，后台回 off',
    htOff === false && htStored === false && !uiOff.shown && stOff?.state === 'off', { ui: htOff, stored: htStored, row: uiOff, st: stOff });

  // 没装本机程序：清单不在。勾上开关后弹窗要说清楚卡在哪，而不是「已开启」
  dropHost();
  await toggleHead();
  const noHost = await seeHead('no-host', stuck(SAYS.noHost));
  const htOn = await W(`chrome.storage.sync.get('tc.settings').then((o) => parseSettings(o['tc.settings']).headTracking)`);
  check('popup 开关：勾选头部追踪立刻写进设置（后台据此连 host）', htOn === true, { stored: htOn });
  check('没装本机程序：弹窗写明没有找到并给出安装命令和「重新检测」按钮，不说工作中', noHost.ok, noHost);

  // 清单在、但登记的是别的扩展；清单在、程序一启动就退出
  putHost({ allowed_origins: ['chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/'] });
  await clickRetry();
  const forbidden = await seeHead('forbidden', stuck(SAYS.forbidden));
  // 等这一轮的两次短重试跑完再换清单：不然排着的那次重试会先把新程序拉起来，启动次数就数不准
  const settled = await until(() => W(`poseRetry === 2 && poseTimer === null && poseConn === null`), Boolean, 12000);
  const dying = counted('dying-host.sh', 'exit 3');
  putHost({ path: dying });
  const beforeDying = launches();
  await clickRetry();
  const failed = await seeHead('host-failed', (u) => stuck(SAYS.failed)(u) && u.diag !== '');
  check('本机程序登记给了别的扩展、或一启动就退出：分别报成「没有登记」和「没有正常启动」，后者带上 Chrome 给的原因',
    forbidden.ok && settled === true && failed.ok && typeof failed.st.error === 'string' && failed.ui.diag.includes(failed.st.error),
    { forbidden, failed });

  // 断开后只有 1 秒和 5 秒两次短重试：点一次「重新检测」，本机程序一共被拉起三次，然后就不再试
  const exhausted = await until(() => W(`poseRetry === 2 && poseTimer === null && poseConn === null`), Boolean, 12000);
  const triedThrice = launches() - beforeDying;
  // 这时装好本机程序：每秒的状态查询、与开关无关的设置改动都不该让后台重连
  putHost();
  await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], spatial: !o['tc.settings'].spatial } }))`);
  await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], spatial: !o['tc.settings'].spatial } }))`);
  await sleep(2600);   // 弹窗这段时间里至少又问了两次状态
  const [unpolled, idleLaunches] = [await headState(), launches()];
  // 关掉弹窗再打开：这一下让后台重连，而且只连一次
  const reopenedIdle = await reopenPopup();
  const live = await seeHead('streaming', working);
  await sleep(1200);
  const liveLaunches = launches();
  check('一启动就退出的本机程序：点一次「重新检测」后一共只被拉起三次（立即一次，1 秒和 5 秒后各一次）',
    exhausted === true && triedThrice === 3, { exhausted, launches: triedThrice });
  check('两次短重试用完后装上本机程序：每秒的状态查询和无关的设置改动不会让后台重连，重新打开弹窗才连上、只连一次，弹窗显示实测帧率并注明是合成姿态',
    unpolled?.state === 'host-failed' && idleLaunches === triedThrice && reopenedIdle && live.ok && liveLaunches === triedThrice + 1 &&
    live.st.source === 'sim' && /合成/.test(live.ui.text), { unpolled, launches: [triedThrice, idleLaunches, liveLaunches], hz: shownHz(live.ui), live });

  // 让 f.test 成为活动标签：页面内的采样定时器不被后台节流
  await W(`chrome.tabs.get(${idF}).then((t) => chrome.tabs.update(t.id, { active: true }))`);
  await sleep(1800);
  const live0 = await head(idF);
  await sleep(2000);
  const live1 = await head(idF);
  const elapsed = (live1?.lastArrival ?? 0) - (live0?.lastArrival ?? 0);
  const fps = elapsed > 0 ? ((live1?.frames ?? 0) - (live0?.frames ?? 0)) / (elapsed / 1000) : 0;
  check('整条链路：模拟 host 的帧经 Native Messaging 到达页面（帧率 25–60 Hz 量级）',
    Boolean(live1) && live1.frames > (live0?.frames ?? 0) + 20 && fps >= 20 && fps <= 70,
    { fps: Number(fps.toFixed(2)), frames: [live0?.frames, live1?.frames], q: live1?.q });

  // 页面侧采样：每帧的 host 单调时间 t 与页面到达时间 performance.now()
  const samples = await c.eval(`new Promise((resolve) => {
      const out = [];
      let last = null;
      const t0 = performance.now();
      const timer = setInterval(() => {
        const h = window.__wsHead ? window.__wsHead() : null;
        if (h && h.t !== null && h.lastArrival !== null && h.t !== last) {
          last = h.t;
          out.push({ t: h.t, at: h.lastArrival, f: h.forward, u: h.up });
        }
        if (performance.now() - t0 >= 1500) { clearInterval(timer); resolve(out); }
      }, 10);
    })`, FS);
  const rows = Array.isArray(samples) ? samples.filter((s) => typeof s.t === 'number' && typeof s.at === 'number') : [];
  // 到达间隔：相邻两帧在页面里的 performance.now() 差
  const intervals = rows.slice(1).map((s, i) => s.at - rows[i].at).filter((v) => v > 0).sort((a, b) => a - b);
  const ipick = (p) => intervals.length ? intervals[Math.min(intervals.length - 1, Math.floor(p * intervals.length))] : null;
  const arrival = { median: ipick(0.5), p95: ipick(0.95), max: ipick(0.999) };
  // 跨进程时钟没有共同原点：用 (到达时间 - host t) 的最小观测值当偏移估计。
  const deltas = rows.map((s) => s.at - s.t * 1000);
  const offset = deltas.length ? Math.min(...deltas) : 0;
  const lat = deltas.map((d) => Math.max(0, d - offset)).sort((a, b) => a - b);
  const pick = (p) => lat.length ? lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] : null;
  const latency = { n: lat.length, median: pick(0.5), p95: pick(0.95), max: pick(0.999) };
  const maxDev = rows.reduce((m, s) => {
    if (!Array.isArray(s.f)) return m;
    return Math.max(m, Math.abs(s.f[0]) + Math.abs(s.f[1]) + Math.abs(s.f[2] + 1));
  }, 0);
  check('整条链路：模拟姿态确实改变了 listener 朝向（不是停留在单位姿态）', maxDev > 0.02, { maxDev });
  check('整条链路：端到端延迟有实际样本（跨进程偏移按最小观测值估计）',
    latency.n >= 20 && latency.median !== null && latency.median >= 0 && latency.max !== null,
    { ...latency, intervalMs: arrival, offsetMs: Number(offset.toFixed(1)) });

  // —— 状态帧：本机程序连着但没有数据时，弹窗要说出卡在哪一步。
  // 模拟 host 按命令改报状态并停发姿态；这几种故障是真实耳机那条路才有的，所以让它按 motion 源来报 ——
  await toHost({ cmd: 'sim-status', source: 'motion', auth: 'denied' });
  const denied = await seeHead('unauthorized', stuck(SAYS.denied));

  // 不合约定的帧：版本不对、取值不在约定内、缺字段、带着 q 的状态帧，以及不是四个有限数、缺 t、长度为零的姿态帧
  const okStatus = { type: 'status', v: 1, source: 'sim', auth: 'notRequired', available: true, headphones: true, error: null };
  const framesBefore = (await pageHead())?.frames;
  for (const frame of [
    { ...okStatus, v: 2 }, { ...okStatus, auth: 'bogus' }, { ...okStatus, available: 'yes' }, { type: 'status' },
    { ...okStatus, q: [1, 0, 0, 0], t: 1 },
    { q: [1, 0, 0], t: 1 }, { q: [1, 0, 0, 'x'], t: 1 }, { q: [1, 0, 0, 0] }, { q: [0, 0, 0, 0], t: 1 }, { hello: 'world' },
  ]) await toHost({ cmd: 'sim-emit', frame });
  await sleep(1300);
  const [afterBad, framesAfter] = [await headState(), (await pageHead())?.frames];
  check('坏帧被整帧忽略：状态仍是上一帧合法状态帧报的「未授权」，页面没有收到新姿态',
    denied.ok && afterBad?.state === 'unauthorized' && typeof framesBefore === 'number' && framesAfter === framesBefore,
    { denied, afterBad, frames: [framesBefore, framesAfter] });

  await toHost({ cmd: 'sim-status', auth: 'notDetermined' });
  const needsAuth = await seeHead('needs-auth', stuck(SAYS.needsAuth));
  // 等待授权时关掉弹窗再打开：本机程序不能被重启（真实环境里那会打断屏幕上的系统授权弹窗）
  const [authPids, authLaunches] = [hostPids(), launches()];
  const reopenedAuth = await reopenPopup();
  const stillAuth = await seeHead('needs-auth', stuck(SAYS.needsAuth));
  await sleep(1200);
  const [authPidsAfter, authLaunchesAfter] = [hostPids(), launches()];
  await toHost({ cmd: 'sim-status', auth: 'authorized', headphones: false, error: '模拟的系统错误 E42' });
  const noPods = await seeHead('no-headphones', (u) => stuck(SAYS.noPods)(u) && u.diag.includes('E42'));
  await toHost({ cmd: 'sim-status', available: false });
  const unavailable = await seeHead('unavailable', stuck(SAYS.unavailable));
  check('状态帧决定弹窗说哪一步：未授权、等待授权、没有耳机（带系统给的错误）、数据不可用，各说各的故障和该做的事，都有「重新检测」，都不说工作中',
    needsAuth.ok && noPods.ok && unavailable.ok, { needsAuth, noPods, unavailable });
  check('等待授权时重新打开弹窗：本机程序没有被重启，状态仍是等待授权',
    reopenedAuth && stillAuth.ok && authPids.length === 1 && JSON.stringify(authPidsAfter) === JSON.stringify(authPids) &&
    authLaunchesAfter === authLaunches, { stillAuth, pids: [authPids, authPidsAfter], launches: [authLaunches, authLaunchesAfter] });

  await toHost({ cmd: 'sim-status', source: 'sim', auth: 'notRequired', available: true, headphones: true, error: null });
  const resumed = await seeHead('streaming', working);
  check('本机程序重新发出姿态后，弹窗回到工作中并显示实测帧率', resumed.ok, { hz: shownHz(resumed.ui), resumed });

  // 正在工作时关掉弹窗再打开：同一个本机程序继续跑，追踪不被打断
  const [livePids, liveLaunchesBefore] = [hostPids(), launches()];
  const reopenedLive = await reopenPopup();
  const reopened = await seeHead('streaming', working);
  await sleep(1200);
  const [livePidsAfter, liveLaunchesAfter] = [hostPids(), launches()];
  check('正在工作时重新打开弹窗：本机程序没有被重启，弹窗直接显示工作中',
    reopenedLive && reopened.ok && livePids.length === 1 && JSON.stringify(livePidsAfter) === JSON.stringify(livePids) &&
    liveLaunchesAfter === liveLaunchesBefore,
    { hz: shownHz(reopened.ui), pids: [livePids, livePidsAfter], launches: [liveLaunchesBefore, liveLaunchesAfter] });

  // —— 旧版 host：只发 q/t，一帧状态帧也没有 ——
  const legacy = counted('legacy-host.sh', `exec "${process.execPath}" "${ROOT}tools/sim-pose.mjs" --legacy "$@"`);
  // 先停掉数据：有「重新检测」按钮的状态才换得了 host
  await toHost({ cmd: 'sim-status', source: 'motion', auth: 'authorized', headphones: false });
  const paused = await seeHead('no-headphones', stuck(SAYS.noPods));
  putHost({ path: legacy });
  const legacyFrom = (await pageHead())?.frames ?? 0;
  await clickRetry();
  const old = await seeHead('streaming', working);
  const legacyTo = (await until(pageHead, (h) => (h?.frames ?? 0) > legacyFrom + 10, 5000))?.frames ?? 0;
  check('旧版 host（只有 q/t、没有状态帧）照样工作：弹窗显示实测帧率、不标成合成姿态，页面收到姿态',
    paused.ok && old.ok && old.st.source === undefined && !/合成/.test(old.ui.text) && legacyTo > legacyFrom + 10,
    { hz: shownHz(old.ui), old, frames: [legacyFrom, legacyTo] });

  // 连着三次重新检测（弹窗按钮发的同一条消息）：旧端口各自退休，最后只剩一条连接、一个进程
  await c.eval(`Promise.all([1, 2, 3].map(() => chrome.runtime.sendMessage({ type: 'head-retry' })))`, P);
  const reconnected = await seeHead('streaming', working);
  const procs = await until(async () => hostPids().length, (n) => n === 1, 6000);
  const calm = await W(`poseFailure === null && poseTimer === null`);
  check('连着三次重新检测：只留下一个本机程序进程，退休的旧连接没有给新连接留下失败原因或重试',
    reconnected.ok && procs === 1 && calm === true, { hz: shownHz(reconnected.ui), procs, calm, reconnected });

  // service worker 被停掉（空闲回收也是这个效果）：弹窗下一次查询把它叫醒，顶层按设置重新连上。
  // 弹窗每秒都在问，新的 worker 可能立刻就起来了，所以不看「有没有 worker」，而是给旧的那个做个记号：
  // 记号没了、本机程序换了进程，才说明后来这个是重新起来并重新连上的
  await W(`(() => { globalThis.__wsOldWorker = true; })()`);
  const pidsBeforeStop = hostPids();
  await c.send('ServiceWorker.stopAllWorkers', {}, A.sessionId);
  await sleep(300);
  const wokeFrom = (await pageHead())?.frames ?? 0;
  const woke = await seeHead('streaming', working, 10000);
  await attachWorkerAgain();
  const freshWorker = await W(`typeof globalThis.__wsOldWorker === 'undefined'`);
  const wokeTo = (await until(pageHead, (h) => (h?.frames ?? 0) > wokeFrom + 5, 5000))?.frames ?? 0;
  const pidsAfterStop = hostPids();
  check('service worker 被停掉后，弹窗的下一次状态查询把它叫醒，后台不用点重试就按设置重新连上，页面又收到姿态',
    freshWorker === true && woke.ok && wokeTo > wokeFrom + 5 && pidsBeforeStop.length === 1 &&
    pidsAfterStop.length === 1 && pidsAfterStop[0] !== pidsBeforeStop[0],
    { freshWorker, hz: shownHz(woke.ui), frames: [wokeFrom, wokeTo], pids: [pidsBeforeStop, pidsAfterStop], woke });

  // 读设置被拒绝（storage 暂时不可用）：同步与重试都不留下未捕获的 promise，开关保持上一次读到的值
  const refused = await W(`(async () => {
      const real = chrome.storage.sync.get;
      let unhandled = 0;
      const count = () => { unhandled++; };
      addEventListener('unhandledrejection', count);
      chrome.storage.sync.get = () => Promise.reject(new Error('模拟：读设置失败'));
      try {
        const stubbed = await getSettings().then(() => false, () => true);
        await syncHeadTrackingSetting();
        const st = await retryHead(false);
        await new Promise((r) => setTimeout(r, 100));
        return { stubbed, unhandled, state: st.state };
      } finally {
        chrome.storage.sync.get = real;
        removeEventListener('unhandledrejection', count);
      }
    })()`);
  const afterRefused = await seeHead('streaming', working);
  check('读设置被拒绝时：没有未捕获的 promise，头部追踪按上一次读到的开关继续工作',
    refused.stubbed === true && refused.unhandled === 0 && refused.state !== 'off' && afterRefused.ok, { refused, afterRefused });

  // 后台被停掉之后从别处关掉开关。先把弹窗换成扩展里一个不轮询的页面，再从那里写设置：
  // 新起来的后台不管是先按旧设置连上、再收到关闭，还是直接被这次关闭叫醒，页面都得复位
  const turned = await until(pageHead, (h) => Array.isArray(h?.forward) && Math.abs(h.forward[0]) > 0.05, 6000);
  const quiet = await gotoInPopupTab(`chrome-extension://${EXT_ID}/manifest.json`);
  await W(`(() => { globalThis.__wsOldWorker = true; })()`);
  await c.send('ServiceWorker.stopAllWorkers', {}, A.sessionId);
  // 把空间音频开关一起改成另一个值：后面重新打开的弹窗要显示这个值，才说明它填的是读到的设置而不是页面的初值
  const spatialFlip = await c.eval(`chrome.storage.sync.get('tc.settings').then(async (o) => {
      const next = { ...o['tc.settings'], headTracking: false, spatial: !o['tc.settings'].spatial };
      await chrome.storage.sync.set({ 'tc.settings': next });
      return next.spatial;
    })`, P);
  const coldReset = await until(pageHead, (h) => h?.q === null && nearVec(h.forward, [0, 0, -1]), 6000);
  await attachWorkerAgain();
  const coldWorker = await W(`typeof globalThis.__wsOldWorker === 'undefined'`);
  const coldProcs = await until(async () => hostPids().length, (n) => n === 0, 6000);
  const reopenedOff = await reopenPopup(false);
  const coldForm = await until(() => c.eval(`JSON.stringify({ head: document.getElementById('headTracking').checked, spatial: document.getElementById('spatial').checked })`, P).then(JSON.parse),
    (f) => f.spatial === spatialFlip, 3000);
  const coldUi = await headUi();
  await W(`chrome.storage.sync.get('tc.settings').then((o) => chrome.storage.sync.set({ 'tc.settings': { ...o['tc.settings'], spatial: ${!spatialFlip} } }))`);
  check('后台被停掉后从别处关掉开关：新起来的后台让页面的 listener 复位、本机程序结束，重新打开的弹窗按读到的设置显示开关是关的、没有状态行',
    quiet && coldWorker === true && reopenedOff && Array.isArray(turned?.forward) && Math.abs(turned.forward[0]) > 0.05 && coldReset?.q === null &&
    nearVec(coldReset.forward, [0, 0, -1]) && nearVec(coldReset.up, [0, 1, 0]) && coldProcs === 0 &&
    coldForm.spatial === spatialFlip && coldForm.head === false && !coldUi.shown,
    { before: turned?.forward, after: coldReset?.forward, coldWorker, procs: coldProcs, form: coldForm, ui: coldUi });

  // 后台以为开关是关着的（刚被「关掉」这个事件叫醒时就是这样），页面却还停在以前的朝向上：
  // 这一次关闭也要让页面复位。这里直接把这次变动交给后台处理设置变动的那个函数
  await poseMsg(idF, [half, 0, half, 0], 9);
  const staleTurn = await until(pageHead, (h) => nearVec(h?.forward, [-1, 0, 0]), 4000);
  await W(`(() => { applyHeadTrackingChange(true, false); })()`);
  const staleReset = await until(pageHead, (h) => h?.q === null && nearVec(h.forward, [0, 0, -1]), 4000);
  check('后台本来就没在连时收到「关掉」：页面仍被复位到正前方',
    nearVec(staleTurn?.forward, [-1, 0, 0]) && staleReset?.q === null && nearVec(staleReset.forward, [0, 0, -1]),
    { before: staleTurn?.forward, after: staleReset?.forward });

  putHost();   // 清单还原成模拟 host
  await toggleHead();
  const backOn = await seeHead('streaming', working);

  // 关掉开关时，后台有一次更早开始的读设置还悬在半路：关闭当场生效，不排在那次读取后面；
  // 那次读取随后带着过时的「开着」回来，也不能把它重新打开
  const staleSettings = await W(`chrome.storage.sync.get('tc.settings').then((o) => o['tc.settings'])`);
  let held = null;
  let afterRelease = null;
  // 只悬住接下来的这一次读取（头部追踪对齐设置的那一次），别的读取照常
  await W(`(() => {
      const real = chrome.storage.sync.get;
      globalThis.__realGet = real;
      globalThis.__heldGet = null;
      chrome.storage.sync.get = (...args) => {
        if (globalThis.__heldGet !== null) return real.apply(chrome.storage.sync, args);
        return new Promise((resolve) => { globalThis.__heldGet = resolve; });
      };
      globalThis.__heldSync = syncHeadTrackingSetting();
    })()`);
  try {
    const reading = await until(() => W(`globalThis.__heldGet !== null`), Boolean, 3000);
    await toggleHead();
    const stopped = await until(pageHead, (h) => h?.q === null && nearVec(h.forward, [0, 0, -1]), 5000);
    const procsHeld = await until(async () => hostPids().length, (n) => n === 0, 6000);
    held = { head: stopped, procs: procsHeld, reading,
      bg: await W(`({ on: poseEnabled, conn: poseConn !== null, timer: poseTimer !== null, failure: poseFailure, pose: latestPose !== null })`) };
    // 放行那次读取，给它过时的「开着」，等对齐设置的那一步跑完
    await W(`(async () => { globalThis.__heldGet({ 'tc.settings': ${JSON.stringify(staleSettings)} }); await globalThis.__heldSync; })()`);
    afterRelease = await W(`({ on: poseEnabled, conn: poseConn !== null, timer: poseTimer !== null })`);
  } finally {
    await W(`(() => {
        chrome.storage.sync.get = globalThis.__realGet;
        delete globalThis.__realGet;
        delete globalThis.__heldGet;
        delete globalThis.__heldSync;
      })()`);
  }
  const htBack = held?.head;
  const htStoredOff = await W(`chrome.storage.sync.get('tc.settings').then((o) => parseSettings(o['tc.settings']).headTracking)`);
  check('关掉头部追踪：设置回 false，后台广播 q:null，listener 复位',
    backOn.ok && staleSettings?.headTracking === true && htStoredOff === false && Boolean(htBack) && htBack.q === null &&
    nearVec(htBack.forward, [0, 0, -1]) && nearVec(htBack.up, [0, 1, 0]),
    { stored: htStoredOff, head: htBack });
  const [uiGone, stGone] = [await until(headUi, (u) => !u.shown, 3000), await headState()];
  check('关掉头部追踪时后台还有一次读设置悬着：关闭当场生效，状态行消失，连接、失败原因和最近一帧姿态都清掉，本机程序进程结束；那次读取带着过时的值回来也不会重新连上',
    held?.reading === true && !held.bg.on && !held.bg.conn && !held.bg.timer && held.bg.failure === null && !held.bg.pose && held.procs === 0 &&
    afterRelease?.on === false && !afterRelease.conn && !afterRelease.timer && !uiGone.shown && stGone?.state === 'off' && hostPids().length === 0,
    { held: held?.bg, procs: held?.procs, afterRelease, ui: uiGone, st: stGone });

  // 本机程序一启动就退出时勾上开关：设置变动和弹窗各自都会让后台去连，合起来仍只拉起三次（立即一次，两次短重试）
  putHost({ path: dying });
  const beforeToggle = launches();
  await toggleHead();
  const toggledFail = await seeHead('host-failed', stuck(SAYS.failed));
  const spent = await until(() => W(`poseRetry === 2 && poseTimer === null && poseConn === null`), Boolean, 12000);
  await sleep(1200);
  const toggleLaunches = launches() - beforeToggle;
  check('勾一次开关、本机程序起不来：一共只拉起三次，弹窗打开时的那一次询问没有多连',
    toggledFail.ok && spent === true && toggleLaunches === 3, { toggledFail, spent, launches: toggleLaunches });
  await toggleHead();

  // 连不上、正排着重试的时候关掉：重试取消，之后不再去连，也不留下上一次的失败原因
  dropHost();
  await toggleHead();
  const pending = await seeHead('no-host', stuck(SAYS.noHost));
  await toggleHead();
  await sleep(1500);   // 原本排在 1 秒后的那次重试已经过点
  const [uiQuit, stQuit] = [await headUi(), await headState()];
  const bgQuit = await W(`({ conn: poseConn !== null, timer: poseTimer !== null, failure: poseFailure })`);
  putHost({ path: hosts.sim.path });   // 清单还原成 smoke 启动时的样子
  check('连不上、正排着重试时关掉开关：重试被取消，后台回 off，状态行消失',
    pending.ok && !uiQuit.shown && stQuit?.state === 'off' && !bgQuit.conn && !bgQuit.timer && bgQuit.failure === null,
    { ui: uiQuit, st: stQuit, bg: bgQuit });

  /* ---------- 弹窗里的工作状态：空间音频那一行、逐个列出的标签、头部追踪在当前标签里的确认 ---------- */
  // 弹窗里用户看得到的（排进版面的才算）
  const pageUi = () => c.eval(`(() => {
      for (const id of ['spatialDetails', 'headDetails']) {
        if (!document.getElementById(id).open) document.querySelector('#' + id + ' > summary').click();
      }
      const seen = (el) => el.getClientRects().length > 0;
      const line = (id) => { const el = document.getElementById(id); return seen(el) ? el.textContent : ''; };
      const list = document.getElementById('spatialTabs');
      return JSON.stringify({
        spatial: line('spatialState'),
        ok: document.getElementById('spatialState').classList.contains('ok'),
        rows: seen(list) ? [...list.querySelectorAll('li')].map((li, i) => {
          const card = li.querySelector('.soundCard');
          const diag = document.querySelectorAll('#spatialDiag li')[i];
          const box = card.getBoundingClientRect();
          return { az: card.title.split(' · ')[1], title: li.querySelector('.tabTitle').textContent,
            here: card.classList.contains('current'), note: seen(diag) ? diag.querySelector('.note').textContent : '',
            mark: card.querySelector('.tabMark').textContent, x: box.x, width: box.width,
            ok: card.classList.contains('ok') }; }) : [],
        headRow: seen(document.getElementById('headRow')),
        headPage: line('headPage') });
    })()`, P).then(JSON.parse);
  // 后台回给弹窗的那一份：从弹窗页面发弹窗自己每秒发的那条消息
  const pageStatus = (tab) => c.eval(`chrome.runtime.sendMessage({ type: 'page-status', tab: ${tab} })`, P);
  // 页面的自述，后台读的就是它
  const report = (id) => W(`chrome.scripting.executeScript({ target: { tabId: ${id} }, world: 'MAIN',
      func: () => (typeof window.__wsReport === 'function' ? window.__wsReport() : null) })
    .then((fs) => fs[0]?.result ?? null)`);
  const labels = async (ids) => (await expectedAz(ids)).map((az) => shared.azLabel(az));

  await reopenPopup(false);
  const defaults = await c.eval(`({ closed: [...document.querySelectorAll('details')].every((d) => !d.open),
    sampleHidden: !document.getElementById('headPage').checkVisibility() })`, P);
  check('弹窗默认收起两组详情与当前页诊断样本', defaults.closed && defaults.sampleHidden, defaults);
  await c.send('Emulation.setDeviceMetricsOverride', { width: 314, height: 600, deviceScaleFactor: 1, mobile: false }, P);
  await setSpatialSetting(true);
  // 把一个标签放到弹窗所在的窗口并设为当前标签（弹窗本身是同一窗口里不活动的标签页）
  const popupWin = await c.eval(`chrome.windows.getCurrent().then((w) => w.id)`, P);
  const toFront = (id) => W(`(async () => {
      const t = await chrome.tabs.get(${id});
      if (t.windowId !== ${popupWin}) await chrome.tabs.move(${id}, { windowId: ${popupWin}, index: -1 });
      await chrome.tabs.update(${id}, { active: true });
    })()`);
  await toFront(idF);

  // 全部停掉：没有标签在发声
  await W(`chrome.tabs.query({}).then((ts) => pauseTabs(ts.map((t) => t.id).filter((id) => id !== undefined)))`);
  const nobody = await until(audibleIds, (ids) => ids.length === 0, 10000);
  const uiSilent = await until(pageUi, (u) => /无声音/.test(u.spatial), 4000);
  check('弹窗·无声音：短状态，无卡片，不显示成功',
    nobody.length === 0 && /无声音/.test(uiSilent.spatial) && uiSilent.rows.length === 0 && !uiSilent.ok,
    { audible: nobody, ui: uiSilent });

  // 只放 F 一个
  await c.eval(`document.getElementById('a').play().then(() => true)`, FS);
  const solo = await until(audibleIds, (ids) => ids.length === 1 && ids[0] === idF, 8000);
  const [wantSingle] = await expectedAz([idF]);
  const uiSingle = await until(pageUi, (u) => u.rows.length === 1 && u.rows[0].ok, 4000);
  const [stSingle, pageSingle] = [await pageStatus(idF), brief(await spatial(idF))];
  check('弹窗·单标签：也按窗口方向定位（不再居中直连），卡片位置与页面里的方位一致并确认已生效',
    same(solo, [idF]) && typeof wantSingle === 'number' && uiSingle.spatial.includes('✓') && uiSingle.rows.length === 1 &&
    uiSingle.rows[0]?.az === shared.azLabel(wantSingle) && uiSingle.rows[0].ok &&
    stSingle?.spatial?.state === 'active' && stSingle.spatial.tabs[0]?.confirm.kind === 'ok' &&
    pageSingle?.on === true && pageSingle.az === wantSingle && pageSingle.n >= 1,
    { audible: solo, want: wantSingle, ui: uiSingle, st: stSingle?.spatial, page: pageSingle });

  // 再开一个同源音频的页面（标题很长）：两个都接得进音频图
  const H = await openPage(c, url('h.test', '/long'));
  const idH = await tabId(url('h.test', '/long'));
  await toFront(idF);
  const pair = await until(audibleIds, (ids) => ids.length === 2 && ids.includes(idH), 8000);
  const uiTwo = await until(pageUi, (u) => u.rows.length === 2 && u.rows.every((r) => r.ok), 5000);
  const wantTwo = await expectedAz(pair);
  const pagesTwo = [];
  for (const id of pair) pagesTwo.push(brief(await spatial(id)));
  check('弹窗·双标签：确认图形与当前蓝框，左右位置对应页面实际方位',
    pair.length === 2 && uiTwo.spatial.includes('✓') && uiTwo.ok &&
    same(uiTwo.rows.map((r) => r.az), await labels(pair)) && uiTwo.rows.every((r) => r.ok && r.mark === '✓') &&
    uiTwo.rows[0].x < uiTwo.rows[1].x && uiTwo.rows.filter((r) => r.here).length === 1 && uiTwo.rows[pair.indexOf(idF)]?.here === true &&
    uiTwo.rows[pair.indexOf(idH)]?.title.startsWith('一个标题特别长的页面') &&
    pagesTwo.every((p, i) => p?.on === true && p.az === wantTwo[i] && p.n >= 1),
    { audible: pair, ui: uiTwo, pages: pagesTwo });
  await c.eval(`(() => { for (const d of document.querySelectorAll('details[open]')) d.querySelector('summary').click(); })()`, P);
  const quietDefaults = await c.eval(`({ text: document.body.innerText, closed: [...document.querySelectorAll('details')].every((d) => !d.open) })`, P);
  check('正常默认态没有逐项确认长句、当前页跟随长行或完整帧率句',
    quietDefaults.closed && !/页面确认已生效|当前标签正在跟着转头|帧\/秒/.test(quietDefaults.text), quietDefaults);

  // 第三个：media 页的视频跨域取音频流，进不了音频图。Chrome 算它在发声，后台也给它分了方位，页面里却没有东西可放
  await c.eval(`document.getElementById('v').play().then(() => true)`, D.sessionId);
  const trio = await until(audibleIds, (ids) => ids.length === 3 && ids.includes(idD), 8000);
  const [atF, atH, atMedia] = [trio.indexOf(idF), trio.indexOf(idH), trio.indexOf(idD)];
  const uiThree = await until(pageUi, (u) => u.rows.length === 3 && u.spatial.includes('2/3'), 5000);
  check('弹窗·部分生效：比例与失败图形，具体原因在展开的详情里',
    trio.length === 3 && !uiThree.spatial.includes('✓') && uiThree.spatial.includes('2/3') && uiThree.rows[atMedia]?.mark === '!' &&
    !uiThree.ok && same(uiThree.rows.map((r) => r.az), await labels(trio)) &&
    /没有生效/.test(uiThree.rows[atMedia]?.note ?? '') && /没有接上/.test(uiThree.rows[atMedia]?.note ?? '') && uiThree.rows[atMedia]?.ok === false &&
    uiThree.rows[atF]?.ok === true && uiThree.rows[atH]?.ok === true && (await report(idD))?.graph === false,
    { audible: trio, ui: uiThree });

  // H 的主线程卡住 4 秒：声音照常在放，页面却答不了话。后台限时之后照样回复
  await c.eval(`(() => {
      document.getElementById('a').currentTime = 0;
      setTimeout(() => { const end = Date.now() + 4000; while (Date.now() < end); }, 100);
      return true;
    })()`, H.sessionId);
  await sleep(400);
  const askedAt = Date.now();
  const stHang = await pageStatus(idF);
  const hangMs = Date.now() - askedAt;
  const uiHang = await until(pageUi, (u) => /没有回答/.test(u.rows[atH]?.note ?? ''), 3000);
  check('弹窗·空间音频：一个页面卡住不回答时，后台限时之后照样回复，那一条写「页面没有回答，无法确认」，不写已生效；别的标签照常',
    stHang?.spatial?.tabs?.[atH]?.confirm.kind === 'no-answer' && stHang.spatial.tabs[atF]?.confirm.kind === 'ok' && hangMs < 1500 &&
    /没有回答/.test(uiHang.rows[atH]?.note ?? '') && /无法确认/.test(uiHang.rows[atH]?.note ?? '') && uiHang.rows[atH]?.ok === false &&
    uiHang.rows[atF]?.ok === true && !/工作中/.test(uiHang.spatial), { hangMs, st: stHang?.spatial, ui: uiHang });
  const uiUnstuck = await until(pageUi, (u) => u.rows.length === 3 && u.rows[atH]?.ok === true, 10000);

  // 页面里没有自述（扩展更新后还没刷新的旧页面就是这样），或者报回来的东西不合约定（字段不全、自相矛盾）：都当作没有回答
  await c.eval(`(() => { window.__wsKeep = window.__wsReport; delete window.__wsReport; return true; })()`, H.sessionId);
  const uiOld = await until(pageUi, (u) => /没有回答/.test(u.rows[atH]?.note ?? ''), 4000);
  await c.eval(`(() => { window.__wsReport = () => ({ graph: true, on: 'yes', az: -60 }); return true; })()`, H.sessionId);
  const stPartial = await pageStatus(idF);
  // 字段齐全、类型都对，但没有音频图却说在运行、有节点：页面一侧不可能这样报
  await c.eval(`(() => { window.__wsReport = () => ({ graph: false, running: true, media: 0, playing: 0, bypass: 0, on: true,
      panner: true, az: ${shared.spatialAzimuths(3)[atH]}, at: ${shared.spatialAzimuths(3)[atH]}, poseFrames: 0, poseAgeMs: null, turnErr: null }); return true; })()`, H.sessionId);
  const stContradict = await pageStatus(idF);
  await c.eval(`(() => { window.__wsReport = window.__wsKeep; delete window.__wsKeep; return true; })()`, H.sessionId);
  const uiRestored = await until(pageUi, (u) => u.rows[atH]?.ok === true, 4000);
  check('弹窗·空间音频：页面里没有自述、或报回来的东西不合约定（字段不全、自相矛盾）时写没有回答，不采信；卡住的页面恢复、自述还原后回到已生效',
    uiUnstuck.rows[atH]?.ok === true && /没有回答/.test(uiOld.rows[atH]?.note ?? '') && uiOld.rows[atH]?.ok === false &&
    stPartial?.spatial?.tabs?.[atH]?.confirm.kind === 'no-answer' && stContradict?.spatial?.tabs?.[atH]?.confirm.kind === 'no-answer' &&
    uiRestored.rows[atH]?.ok === true,
    { old: uiOld.rows[atH], partial: stPartial?.spatial?.tabs?.[atH], contradict: stContradict?.spatial?.tabs?.[atH], restored: uiRestored.rows[atH] });

  // 同一个页面里另有一路跨站的声音在放：它进不了音频图，不分左右，这一条不能写已生效
  await c.eval(`(() => { window.__wsSide = new Audio('http://media.test:${port}/tone.wav'); window.__wsSide.loop = true;
      return window.__wsSide.play().then(() => true); })()`, H.sessionId);
  const uiBypass = await until(pageUi, (u) => /没有经过扩展/.test(u.rows[atH]?.note ?? ''), 5000);
  const repBypass = await report(idH);
  await c.eval(`(() => { window.__wsSide.pause(); return true; })()`, H.sessionId);
  const uiBypassGone = await until(pageUi, (u) => u.rows[atH]?.ok === true, 5000);
  check('弹窗·空间音频：页面里有一路声音没有经过扩展时，那一条写「有声音没有经过扩展」、不写已生效，整句不写工作中；那一路停下后回到已生效',
    repBypass?.bypass === 1 && repBypass.playing >= 1 && /没有生效/.test(uiBypass.rows[atH]?.note ?? '') && uiBypass.rows[atH]?.ok === false &&
    !/工作中/.test(uiBypass.spatial) && uiBypassGone.rows[atH]?.ok === true,
    { report: repBypass, row: uiBypass.rows[atH], after: uiBypassGone.rows[atH] });

  // 在弹窗里关掉空间音频开关，再打开
  await c.eval(`document.getElementById('spatial').click()`, P);
  const uiSpatialOff = await until(pageUi, (u) => /已关闭/.test(u.spatial) && u.rows.length === 0, 4000);
  const pagesOff = [];
  for (const id of [idF, idH]) pagesOff.push(brief(await spatial(id)));
  await c.eval(`document.getElementById('spatial').click()`, P);
  const uiSpatialOn = await until(pageUi, (u) => u.rows.length === 3 && u.rows.filter((r) => r.ok).length === 2, 5000);
  check('弹窗·关闭：短状态，页面回到直连；再打开后显示三张卡片',
    /已关闭/.test(uiSpatialOff.spatial) && uiSpatialOff.rows.length === 0 &&
    pagesOff.every((p) => p?.on === false && p.n === 0) &&
    uiSpatialOn.rows.length === 3 && uiSpatialOn.rows[atF]?.ok === true && uiSpatialOn.rows[atH]?.ok === true,
    { off: uiSpatialOff, pages: pagesOff, on: uiSpatialOn });

  // 拖动标签换位置：后台不重新分配，页面停在原来分到的方位上。弹窗对照的是后台实际发给它的方位，照样确认已生效
  const byTitle = (u, re) => u.rows.find((r) => re.test(r.title));
  const beforeMove = await until(pageUi, (u) => u.rows.length === 3 && u.rows.filter((r) => r.ok).length === 2, 4000);
  const order0 = await audibleIds();
  await W(`chrome.tabs.move(${order0[0]}, { index: -1 }).then(() => true)`);
  const order1 = await until(audibleIds, (ids) => ids.length === 3 && ids[0] !== order0[0], 4000);
  await sleep(1500);
  const moved = await pageUi();
  const keep = [/^smoke$/, /^一个标题特别长的页面/].map((re) => [byTitle(beforeMove, re), byTitle(moved, re)]);
  check('弹窗·拖动：卡片保留实际方位，不按新顺序重新假定左右',
    order1[0] !== order0[0] && moved.rows.length === 3 &&
    keep.every(([a, b]) => a && b && a.az === b.az && a.x === b.x && a.ok && b.ok && b.mark === '✓'),
    { order: [order0, order1], before: beforeMove.rows, after: moved.rows });

  // 头部追踪：合成姿态源在发数据，当前标签是 F（有声音经过扩展）
  const uiHeadIdle = await pageUi();
  putHost();
  await toggleHead();
  const liveHead = await seeHead('streaming', working);
  const uiFollow = await until(pageUi, (u) => /正在跟着转头/.test(u.headPage), 5000);
  const repFollow = await report(idF);
  check('弹窗·合成姿态：展开详情可见当前页诊断，页面实际收到姿态且朝向已跟上',
    liveHead.ok && /正在跟着转头/.test(uiFollow.headPage) && uiFollow.headRow &&
    repFollow?.graph === true && repFollow.running === true && repFollow.poseAgeMs !== null && repFollow.poseAgeMs < 2000 &&
    repFollow.turnErr !== null && repFollow.turnErr < 20, { head: liveHead.ui.text, ui: uiFollow.headPage, page: repFollow });

  // 当前标签换成没有声音的页面，再换成扩展进不去的页面
  await toFront(idG);
  const uiNoAudio = await until(pageUi, (u) => /没有接上它的声音/.test(u.headPage), 5000);
  const idInner = await W(`chrome.tabs.create({ windowId: ${popupWin}, url: 'chrome://version/', active: true }).then((t) => t.id)`);
  const uiInner = await until(pageUi, (u) => /进不去/.test(u.headPage), 5000);
  await W(`chrome.tabs.remove(${idInner})`);
  check('弹窗·头部追踪：后台在收姿态、当前标签却用不上时照实说（没有声音经过扩展的写转头听不出变化，扩展进不去的页面写无法确认），都不写正在跟着转头',
    /没有接上它的声音/.test(uiNoAudio.headPage) && /听不出变化/.test(uiNoAudio.headPage) && !/正在跟着转头/.test(uiNoAudio.headPage) &&
    /进不去/.test(uiInner.headPage) && /无法确认/.test(uiInner.headPage) && !/正在跟着转头/.test(uiInner.headPage),
    { noAudio: uiNoAudio.headPage, inner: uiInner.headPage });
  // 七个真实长标题媒体页；先停止旧的短标题页和跨域媒体，所有卡片来自原消息通道。
  await c.eval(`document.getElementById('a').pause()`, FS);
  await c.eval(`document.getElementById('v').pause()`, D.sessionId);
  for (let i = 0; i < 6; i++) await openPage(c, url('long' + i + '.test', '/long'));
  await toFront(idH);
  const seven = await until(pageUi, (u) => u.rows.length === 7 && u.rows.every((r) => r.ok), 10000);
  const bounds = await c.eval(`(() => {
    const field = document.getElementById('spatialTabs');
    const f = field.getBoundingClientRect();
    return { width: document.body.clientWidth, scrollWidth: document.documentElement.scrollWidth,
      fieldWidth: field.clientWidth, fieldScrollWidth: field.scrollWidth,
      height: f.height, scrollHeight: field.scrollHeight,
      titles: [...document.querySelectorAll('.tabTitle')].map((t) => ({ clipped: t.scrollWidth > t.clientWidth, nowrap: getComputedStyle(t).whiteSpace })) };
  })()`, P);
  check('七个长标题：全部确认、标题单行截短、方位区有界且横向无溢出',
    seven.rows.length === 7 && seven.rows.every((r) => r.ok) && bounds.scrollWidth <= bounds.width &&
    bounds.fieldScrollWidth <= bounds.fieldWidth && bounds.height <= 167 && bounds.scrollHeight >= bounds.height &&
    bounds.titles.every((t) => t.clipped && t.nowrap === 'nowrap'), { rows: seven.rows, bounds });

  // 关掉头部追踪：状态行消失，那一句换成未启用
  await toFront(idF);
  await toggleHead();
  const uiHeadOff = await until(pageUi, (u) => /未启用/.test(u.headPage) && !u.headRow, 4000);
  putHost({ path: hosts.sim.path });   // 清单还原成 smoke 启动时的样子
  check('弹窗·头部追踪：开关关着时（打开之前、关掉之后）都写「未启用，声音位置固定，不随转头变化」，没有状态行',
    [uiHeadIdle, uiHeadOff].every((u) => /未启用/.test(u.headPage) && /固定/.test(u.headPage) && /不随转头变化/.test(u.headPage) && !u.headRow),
    { before: uiHeadIdle.headPage, after: uiHeadOff.headPage });
}

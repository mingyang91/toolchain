// 共用逻辑（SETTINGS_KEY、parseSettings、inList、wsMediaSweep……）在 shared.js；
// seed.js 由构建从本地 seed-settings.json 生成（gitignore），没有时用代码默认值。
importScripts('shared.js');
try { importScripts('seed.js'); } catch { /* 没有本地种子 */ }

const NONE: number = chrome.tabGroups.TAB_GROUP_ID_NONE;
const CLOSED_KEY = 'tc.closed';

const getSettings = async (): Promise<Settings> => {
  const stored: Record<string, unknown> = await chrome.storage.sync.get({ [SETTINGS_KEY]: DEFAULTS });
  return parseSettings(stored[SETTINGS_KEY]);
};

// 首次安装且 sync 里还没有设置时，用打包进扩展的种子（或代码默认值）初始化
const seedSettings = async (): Promise<boolean> => {
  const stored: Record<string, unknown> = await chrome.storage.sync.get(SETTINGS_KEY);
  if (stored[SETTINGS_KEY] !== undefined) return false;
  const seed: unknown = typeof wsSeed === 'undefined' ? null : wsSeed;
  await chrome.storage.sync.set({ [SETTINGS_KEY]: parseSettings(seed ?? DEFAULTS) });
  return true;
};

// 站点补丁（离焦守卫 + 网页全屏）按设置里的域名动态注册，document_start 同步注入。
// 一轮同步：看一眼条目在不在，在就 updateContentScripts 原地换 matches（不再先注销后注册，
// 两次调用之间 service worker 被停掉也不会留下没有补丁的状态），不在就注册，设置里没有域名就注销。
// 看到的可能比 Chrome 的登记表慢一拍：正在登记的条目 getRegisteredContentScripts 看不到，
// register 却报 Duplicate script ID，update 报 not fully registered。所以失败了等一下重看，
// 试完还不行就把最后一次的错误原样抛出。同一份设置重复执行多少次，结果都一样；
// 不同设置之间谁后生效由 syncPatchScript 的串行链保证，不由这个函数保证。
// updateContentScripts 不改条目的 world（Chrome for Testing 158 实测）：要改这个字段得先注销。
const PATCH_ID = 'tc-patch';
const PATCH_RETRY_MS = [20, 100, 500];
const syncPatchScriptOnce = async (): Promise<void> => {
  const { hosts } = await getSettings();
  const matches = hosts
    .map((h) => String(h).trim().replace(/^www\./, ''))
    .filter((h) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(h))
    .map((h) => `*://*.${h}/*`);
  const script: chrome.scripting.RegisteredContentScript = {
    id: PATCH_ID,
    matches,
    js: ['patch.js'],
    runAt: 'document_start',
    allFrames: false,
    world: 'MAIN',
    persistAcrossSessions: true,
  };

  for (let attempt = 0; ; attempt++) {
    try {
      const registered = (await chrome.scripting.getRegisteredContentScripts({ ids: [PATCH_ID] })).length > 0;
      if (!matches.length) {
        // 看不到也注销一次：正在登记的条目看不到，注销却能取消那次登记；
        // 本来就没有时 Chrome 报 Nonexistent script ID，那正是要的结果
        try {
          await chrome.scripting.unregisterContentScripts({ ids: [PATCH_ID] });
        } catch (err) {
          if (registered) throw err;
        }
      } else if (registered) {
        await chrome.scripting.updateContentScripts([script]);
      } else {
        await chrome.scripting.registerContentScripts([script]);
      }
      return;
    } catch (err) {
      const wait = PATCH_RETRY_MS[attempt];
      if (wait === undefined) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
};

// 安装时种子写入会触发 onChanged，与 onInstalled 自己的调用撞在一起；串起来跑，每次都重读设置
let patchChain: Promise<void> = Promise.resolve();
const syncPatchScript = (): Promise<void> => {
  patchChain = patchChain.then(syncPatchScriptOnce, syncPatchScriptOnce).catch(() => undefined);
  return patchChain;
};

// 在目标标签的所有 frame 里暂停正在播放的媒体（含 new Audio() 这种游离元素）
const pauseTabs = async (tabIds: number[]): Promise<number> => {
  let total = 0;
  for (const tabId of tabIds) {
    try {
      const frames = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        func: (): number => {
          // 收起的标签要保持安静：全局恢复不再管这些标签里记下的媒体
          window.__wsHold?.clear();
          if (typeof window.__tcPause === 'function') return window.__tcPause();
          let n = 0;
          for (const m of document.querySelectorAll('video,audio')) {
            const el = m as HTMLMediaElement;
            if (!el.paused) { el.pause(); n++; }
          }
          return n;
        },
      });
      for (const f of frames) total += typeof f.result === 'number' ? f.result : 0;
    } catch {
      // chrome:// 页面、扩展页、已关闭的标签拿不到执行环境
    }
  }
  return total;
};

type SwitchOutcome = Omit<SwitchedWindow, 'windowId'>;

// 折叠之后跳到组后面的第一个标签；组已经在最后就新开一个
const switchAway = async (windowId: number, groupId: number): Promise<SwitchOutcome | null> => {
  const tabs = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
  const grouped = tabs.filter((t) => t.groupId === groupId);
  if (!grouped.length) return null;

  const lastIdx = Math.max(...grouped.map((t) => t.index));
  const next = tabs.find((t) => t.index > lastIdx && t.groupId !== groupId);
  const activeOf = async (): Promise<chrome.tabs.Tab | null> =>
    (await chrome.tabs.query({ windowId, active: true }))[0] ?? null;
  const outside = (t: chrome.tabs.Tab | null): boolean => !!t && t.groupId !== groupId;

  // 逐级加强：update 失败就用 highlight，还不行才把窗口拉到前台再试
  const activate = async (tab: chrome.tabs.Tab): Promise<{ active: chrome.tabs.Tab | null; method: string }> => {
    let method = 'update';
    try { await chrome.tabs.update(tab.id ?? -1, { active: true }); } catch { /* 后台窗口偶尔会拒 */ }
    let active = await activeOf();
    if (outside(active)) return { active, method };

    method = 'highlight';
    try { await chrome.tabs.highlight({ windowId, tabs: [tab.index] }); } catch { /* 分屏/不可高亮 */ }
    await new Promise((r) => setTimeout(r, 80));
    active = await activeOf();
    if (outside(active)) return { active, method };

    method = 'focus';
    try {
      // 窗口已经在前台就别再 focus：少一次窗口级操作
      const win = await chrome.windows.get(windowId);
      if (!win.focused) await chrome.windows.update(windowId, { focused: true });
      await chrome.tabs.update(tab.id ?? -1, { active: true });
    } catch { /* 窗口已关闭 */ }
    await new Promise((r) => setTimeout(r, 80));
    active = await activeOf();
    return { active, method };
  };

  if (next) {
    const r = await activate(next);
    return {
      id: next.id ?? -1,
      url: next.url,
      created: false,
      method: r.method,
      activeAfter: r.active?.url ?? null,
      ok: outside(r.active),
    };
  }

  const created = await chrome.tabs.create({ windowId, active: true });
  const active = await activeOf();
  return {
    id: created.id ?? -1,
    url: created.pendingUrl ?? created.url,
    created: true,
    method: 'create',
    activeAfter: active?.url ?? null,
    ok: outside(active),
  };
};

const collapseGroup = async (host: string, byWindow: Map<number, chrome.tabs.Tab[]>): Promise<CollapseResult> => {
  const groups = new Map<number, number>();   // windowId -> groupId
  const groupedTabIds: number[] = [];

  for (const [windowId, list] of byWindow) {
    const tabIds = list.map((t) => t.id).filter((id): id is number => id !== undefined);
    if (!tabIds.length) continue;
    const ids = new Set(list.map((t) => t.groupId));
    // 已经整组收在一起就直接折叠，别每次重复按键都新建一个组
    const existing = ids.size === 1 ? [...ids][0] ?? NONE : NONE;
    const groupId = existing !== NONE
      ? existing
      : await chrome.tabs.group({ tabIds: tabIds as [number, ...number[]], createProperties: { windowId } });
    await chrome.tabGroups.update(groupId, { collapsed: true, title: host });
    // 组挪到标签栏最前面，后面的标签依次后移
    try { await chrome.tabGroups.move(groupId, { index: 0 }); } catch { /* 已经是最前 */ }
    groups.set(windowId, groupId);
    groupedTabIds.push(...tabIds);
  }

  const paused = await pauseTabs(groupedTabIds);

  // 每个被折叠的窗口都要切走，否则那个窗口的活动标签还藏在折叠组里
  const switched: SwitchedWindow[] = [];
  const info: NonNullable<CollapseResult['groups']> = [];
  for (const [windowId, groupId] of groups) {
    const s = await switchAway(windowId, groupId);
    if (s) switched.push({ windowId, ...s });
    const group = await chrome.tabGroups.get(groupId);
    const inGroup = (await chrome.tabs.query({ windowId })).filter((t) => t.groupId === groupId);
    info.push({
      windowId,
      groupId,
      collapsed: group.collapsed,
      firstIndex: inGroup.length ? Math.min(...inGroup.map((t) => t.index)) : null,
    });
  }

  return { ok: true, host, mode: 'collapse', count: groupedTabIds.length, windows: groups.size, groups: info, paused, switched };
};

// 记住被收起的组（只存 session，浏览器重启就清空）
const rememberClosed = async (entry: ClosedEntry): Promise<void> => {
  const o = await chrome.storage.session.get({ [CLOSED_KEY]: [] as ClosedEntry[] });
  const raw = o[CLOSED_KEY];
  const list: ClosedEntry[] = Array.isArray(raw) ? (raw as ClosedEntry[]) : [];
  list.unshift(entry);
  await chrome.storage.session.set({ [CLOSED_KEY]: list.slice(0, 10) });
};

// 关闭整组：记录 URL -> 关掉标签 -> 把同一个位置上的标签设为活动
const closeGroup = async (host: string, byWindow: Map<number, chrome.tabs.Tab[]>): Promise<CollapseResult> => {
  let closed = 0;
  const switched: SwitchedWindow[] = [];

  for (const [windowId, list] of byWindow) {
    const record: ClosedTab[] = list
      .map((t) => ({ url: t.url ?? '', title: t.title, index: t.index }))
      .filter((t) => t.url.length > 0);
    const tabIds = list.map((t) => t.id).filter((id): id is number => id !== undefined);
    if (!record.length || !tabIds.length) continue;

    const firstIndex = Math.min(...record.map((t) => t.index));
    await rememberClosed({ host, windowId, at: Date.now(), tabs: record });
    await chrome.tabs.remove(tabIds);
    closed += tabIds.length;

    const after = (await chrome.tabs.query({ windowId })).sort((a, b) => a.index - b.index);
    const target = after.find((t) => t.index >= firstIndex) ?? after[after.length - 1];
    if (target && target.id !== undefined) {
      await chrome.tabs.update(target.id, { active: true });
      switched.push({ windowId, id: target.id, url: target.url, created: false, ok: true });
    } else {
      const created = await chrome.tabs.create({ windowId, active: true });
      switched.push({ windowId, id: created.id ?? -1, url: created.pendingUrl ?? created.url, created: true, ok: true });
    }
  }

  return { ok: true, host, mode: 'close', closed, windows: byWindow.size, switched };
};

// 恢复最近一次收起的那一组
const restoreLast = async (): Promise<RestoreResult> => {
  const o = await chrome.storage.session.get({ [CLOSED_KEY]: [] as ClosedEntry[] });
  const raw = o[CLOSED_KEY];
  const list: ClosedEntry[] = Array.isArray(raw) ? [...(raw as ClosedEntry[])] : [];
  const entry = list.shift();
  if (!entry) return { ok: false, error: 'nothing-to-restore' };
  await chrome.storage.session.set({ [CLOSED_KEY]: list });

  let windowId: number | undefined = entry.windowId;
  try { await chrome.windows.get(windowId); } catch { windowId = undefined; }

  const ids: number[] = [];
  for (const t of entry.tabs) {
    try {
      const created = await chrome.tabs.create({ url: t.url, windowId, active: false });
      if (created.id !== undefined) ids.push(created.id);
    } catch { /* 单个失败不影响其余 */ }
  }

  let groupId: number | null = null;
  const firstId = ids[0];
  if (ids.length > 1 && firstId !== undefined) {
    const wid = windowId ?? (await chrome.tabs.get(firstId)).windowId;
    const gid = await chrome.tabs.group({ tabIds: ids as [number, ...number[]], createProperties: { windowId: wid } });
    await chrome.tabGroups.update(gid, { title: entry.host });
    groupId = gid;
  }
  return { ok: true, host: entry.host, restored: ids.length, groupId };
};

const collectByWindow = async (host: string): Promise<Map<number, chrome.tabs.Tab[]>> => {
  const tabs = await chrome.tabs.query({});
  const byWindow = new Map<number, chrome.tabs.Tab[]>();
  for (const t of tabs) {
    if (t.pinned) continue;   // 固定标签不参与收起
    if (!sameSite(hostOf(t.url), host)) continue;
    const bucket = byWindow.get(t.windowId);
    if (bucket) bucket.push(t);
    else byWindow.set(t.windowId, [t]);
  }
  return byWindow;
};

// 兜底：只管 Chrome 长按 Esc 计时（1.5 秒）到点的那一小段：1.3 秒时还全屏、1.9 秒时不全屏了，
// 才恢复。用户在这之前或之后自己退出全屏，不会被拉回去。根因在 content.ts（三连 Esc 改为松开时触发）。
const FULLSCREEN_STILL_MS = 1300;
const FULLSCREEN_GUARD_MS = 1900;
const guardFullscreen = async (windowIds: number[]): Promise<void> => {
  const before: number[] = [];
  for (const id of windowIds) {
    try { if ((await chrome.windows.get(id)).state === 'fullscreen') before.push(id); } catch { /* 已关闭 */ }
  }
  if (!before.length) return;
  const still: number[] = [];
  setTimeout(() => {
    void (async () => {
      for (const id of before) {
        try { if ((await chrome.windows.get(id)).state === 'fullscreen') still.push(id); } catch { /* 已关闭 */ }
      }
    })();
  }, FULLSCREEN_STILL_MS);
  setTimeout(() => {
    void (async () => {
      for (const id of still) {
        try {
          const w = await chrome.windows.get(id);
          if (w.state !== 'fullscreen') await chrome.windows.update(id, { state: 'fullscreen' });
        } catch { /* 窗口已关闭 */ }
      }
    })();
  }, FULLSCREEN_GUARD_MS);
};

const handleCollapse = async (host: string): Promise<CollapseResult> => {
  const settings = await getSettings();
  if (settings.escScope === 'list' && !inList(host, settings.hosts)) {
    return { ok: false, error: 'host-not-listed', host };
  }
  const byWindow = await collectByWindow(host);
  if (!byWindow.size) return { ok: true, host, mode: settings.mode, count: 0 };
  await guardFullscreen([...byWindow.keys()]);
  return settings.mode === 'collapse' ? collapseGroup(host, byWindow) : closeGroup(host, byWindow);
};

/* ================= 全局暂停 / 恢复 ================= */

// 用户自己把被记下的媒体放起来、持续播放这么久，就算用户接手，恢复时不再碰它
const TAKEOVER_MS = 1000;

const getPause = async (): Promise<PauseState> => {
  const o: Record<string, unknown> = await chrome.storage.session.get(PAUSE_KEY);
  return parsePause(o[PAUSE_KEY]);
};

// 在每个 http(s) 标签的所有 frame（含跨域 iframe）的 MAIN world 里跑 wsMediaSweep
const sweepAll = async (action: 'pause' | 'resume', token: string): Promise<number> => {
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  const counts = await Promise.all(tabs.map(async (t): Promise<number> => {
    if (t.id === undefined || t.discarded) return 0;
    try {
      const frames = await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true },
        world: 'MAIN',
        func: wsMediaSweep,
        args: [action, token, TAKEOVER_MS],
      });
      return frames.reduce((n, f) => n + (typeof f.result === 'number' ? f.result : 0), 0);
    } catch {
      return 0;   // 错误页、正在卸载的标签拿不到执行环境
    }
  }));
  return counts.reduce((a, b) => a + b, 0);
};

// 两次切换不能交错：三连空格和 popup 按钮可能几乎同时到
let pauseChain: Promise<unknown> = Promise.resolve();

const togglePause = (): Promise<PauseResult> => {
  const run = pauseChain.then(async (): Promise<PauseResult> => {
    const cur = await getPause();
    if (!cur.paused) {
      const token = crypto.randomUUID();
      // 先落盘再暂停：中途 service worker 被回收，恢复时也还认得这个 token
      await chrome.storage.session.set({ [PAUSE_KEY]: { paused: true, token, at: Date.now(), count: 0 } });
      const count = await sweepAll('pause', token);
      await chrome.storage.session.set({ [PAUSE_KEY]: { paused: true, token, at: Date.now(), count } });
      return { ok: true, paused: true, count };
    }
    const count = await sweepAll('resume', cur.token);
    await chrome.storage.session.set({ [PAUSE_KEY]: { paused: false, token: '', at: Date.now(), count } });
    return { ok: true, paused: false, count };
  });
  pauseChain = run.catch(() => undefined);
  return run;
};

/* ================= 按标签页定位的空间音频 ================= */

// 上一次发给每个标签的方位；-1 表示「已关掉（on: false）」，没记过就是 undefined。
// 只在内存里：service worker 被回收后是空的，下一次重算会给所有标签补一遍，不会留下旧方位。
const PLACE_OFF = -1;
const lastPlaced = new Map<number, number>();

const sendPlace = async (tabId: number, on: boolean, az: number): Promise<boolean> => {
  const message: WsPlaceMessage = { type: 'ws-place', on, az, el: 0 };
  try {
    await chrome.tabs.sendMessage(tabId, message);
    return true;
  } catch {
    return false;   // chrome:// 这类没有内容脚本的标签
  }
};

// 正在发声的标签，按标签 index 排序（同一组标签每次算出的方位一致）；跨窗口时 index 相同的按窗口排
const audibleTabs = async (): Promise<chrome.tabs.Tab[]> => {
  const tabs = await chrome.tabs.query({ audible: true });
  return tabs
    .filter((t) => t.id !== undefined && !t.discarded)
    .sort((a, b) => (a.index - b.index) || (a.windowId - b.windowId));
};

// 显示器布局：chrome.system.display（需要 system.display 权限，安装时没有警告）。
// 读不到（权限被拿掉、平台不支持）时是空数组，spatialPlan 把所有窗口当作在正前，退回按标签顺序拉开。
const readDisplays = async (): Promise<DisplayLite[]> => {
  try {
    const info = await chrome.system.display.getInfo();
    return info.filter((d) => d.isEnabled !== false && d.mirroringSourceId === '').map((d) => ({
      id: d.id, name: d.name, isPrimary: d.isPrimary,
      bounds: { left: d.bounds.left, top: d.bounds.top, width: d.bounds.width, height: d.bounds.height },
    }));
  } catch {
    return [];
  }
};

// 每个窗口在桌面上的位置（DIP，与显示器 bounds 同一坐标系）。最小化的窗口 left/top 不可靠，不带：它里面的标签当作在正前
const readWindows = async (): Promise<Record<number, ScreenRect>> => {
  const out: Record<number, ScreenRect> = {};
  for (const w of await chrome.windows.getAll()) {
    if (w.id === undefined || w.state === 'minimized') continue;
    if (w.left === undefined || w.top === undefined || w.width === undefined || w.height === undefined) continue;
    out[w.id] = { left: w.left, top: w.top, width: w.width, height: w.height };
  }
  return out;
};

const readManual = async (): Promise<Record<number, number>> => {
  try {
    const o: Record<string, unknown> = await chrome.storage.session.get(MANUAL_KEY);
    return parseManual(o[MANUAL_KEY]);
  } catch {
    return {};
  }
};

const forgetManual = async (tabId: number): Promise<void> => {
  const manual = await readManual();
  if (!(tabId in manual)) return;
  delete manual[tabId];
  try { await chrome.storage.session.set({ [MANUAL_KEY]: manual }); } catch { /* 会话存储不可用 */ }
};

// 此刻每个发声标签该放在哪：窗口位置、显示器布局、参照显示器和手动位置一起交给 spatialPlan。
// 同步方位、新页面来问、弹窗读状态都走这一个函数，三处算出来的是同一个值
interface PlanNow { settings: Settings; audible: chrome.tabs.Tab[]; plan: SpatialPlace[] }
const planNow = async (): Promise<PlanNow> => {
  const [settings, audible, windows, displays, manual] =
    await Promise.all([getSettings(), audibleTabs(), readWindows(), readDisplays(), readManual()]);
  const plan = spatialPlan({
    enabled: settings.spatial,
    tabs: audible.flatMap((t) => (t.id === undefined ? [] : [{ id: t.id, windowId: t.windowId, index: t.index }])),
    windows, displays, refId: settings.spatialRef, manual,
  });
  return { settings, audible, plan };
};

// 按当前的可听集合、窗口位置和手动位置重算方位，只给方位变了的标签发一条 ws-place。
// 多次调用排成一条链：后一次一定在前一次记好 lastPlaced 之后才读快照，旧快照不会晚于新快照发出。
// 链上不等发送结果：发往被冻结标签的消息可能几分钟都不回，等它会把后面的重算一起卡住。
// 事件常常挨着来（换窗口 = 失焦 + 得焦，显示器重排 = 多个窗口一起挪）：链上已经排着一次还没开始的重算时不再加，
// 那一次开始时读到的就是最新位置。onBoundsChanged 只在松手后来一次（Chromium 源码，见 #294 调研），拖动途中声音不跟着走
let spatialChain: Promise<void> = Promise.resolve();
let spatialQueued = false;
const syncSpatialNow = async (): Promise<void> => {
  spatialQueued = false;
  const [{ plan }, all] = await Promise.all([planNow(), chrome.tabs.query({})]);
  const want = new Map<number, number>();
  for (const p of plan) if (p.az !== null) want.set(p.id, p.az);

  for (const t of all) {
    const id = t.id;
    if (id === undefined || t.discarded) continue;
    const target = want.get(id);
    const prev = lastPlaced.get(id);
    if (target === undefined ? prev === PLACE_OFF : prev === target) continue;   // 没变化
    lastPlaced.set(id, target ?? PLACE_OFF);
    void sendPlace(id, target !== undefined, target ?? 0);
  }
};
const syncSpatial = (): Promise<void> => {
  if (spatialQueued) return spatialChain;
  spatialQueued = true;
  spatialChain = spatialChain.then(syncSpatialNow, syncSpatialNow).catch(() => { spatialQueued = false; });
  return spatialChain;
};

// content script 启动时来问自己的方位。不走 lastPlaced：标签刷新前后 id 不变，
// 页面里的音频图却是全新的，必须每次都按当前的可听集合算一条发回去。
const handleSpatialHello = async (tabId: number): Promise<SpatialReply> => {
  const { plan } = await planNow();
  // 设置里关掉、或这个标签没在发声时 on: false：回到直连。在发声的（单路也是）按窗口方向或手动位置定位
  const mine = plan.find((p) => p.id === tabId)?.az ?? null;
  const on = mine !== null;
  const az = mine ?? 0;
  lastPlaced.set(tabId, on ? az : PLACE_OFF);
  await sendPlace(tabId, on, az);
  // 新标签页顺手拿一帧最新的头部姿态，不用等下一帧原生数据
  const pose = poseEnabled && latestPose ? { q: [...latestPose.q], t: latestPose.t } : null;
  return { ok: true, on, az, pose };
};

/* ================= 头部追踪（Native Messaging） =================
   host 与扩展之间是 Chrome 的 Native Messaging：两端都是 4 字节小端长度 + UTF-8 JSON。
   connectNative 把 host 的帧去掉长度头后作为对象交给 onMessage，所以扩展侧看到的是已经切好的对象；
   真正需要处理跨 chunk 切帧的是 host 读 stdin 的那一侧（tools/sim-pose.mjs 的 createFrameParser，
   test/unit.mjs 里逐字节喂给它验证过）。这里做的是逐帧校验、广播，以及记下这条链路卡在哪一步。
   host 不在是默认状态：只有设置打开才连接，失败不写日志，原因留给 popup 的状态行显示。 */

const NATIVE_HOST = 'com.whitedsepulchre.spatial_probe';
// 断开后只做两次短重试。没有打开的连接时 service worker 约 30 秒空闲就被回收，更长的定时器不保证执行；
// 之后的重连由三件事触发：service worker 被唤醒（顶层的 syncHeadTrackingSetting）、
// popup 打开时的一次 head-retry、用户点「重新检测」。
const POSE_RETRY_MS = [1000, 5000];

/** 一条连接上观察到的东西。端口换了就整份丢掉：旧端口迟到的回调认不到新连接上 */
interface PoseConn {
  port: chrome.runtime.Port;
  openedAt: number;
  /** 这条连接上最近一帧合法的状态帧；旧 host 不发，一直是 null */
  host: HostStatus | null;
  lastPoseAt: number | null;
  /** 最近 1 秒内各姿态帧的到达时间（performance.now()） */
  stamps: number[];
}

let poseConn: PoseConn | null = null;
let poseEnabled = false;
// 是不是 macOS：第一次同步设置时查一次；查之前是 null
let poseMac: boolean | null = null;
// 平台没查到时的原因（已限长）；查到之后是 null
let posePlatformError: string | null = null;
let poseRetry = 0;
let poseTimer: ReturnType<typeof setTimeout> | null = null;
// 最近一次断开时 Chrome 给的 lastError 原文（可能是空串，显示前由 headStatusOf 限长）；
// 没有断开过、或开关关掉之后是 null
let poseFailure: string | null = null;
let latestPose: { q: number[]; t: number } | null = null;
// 广播用的标签 id 缓存：25–60 帧/秒不适合每帧都查一次 tabs
let poseTabs: number[] = [];

const refreshPoseTabs = async (): Promise<void> => {
  try {
    const ids: number[] = [];
    for (const t of await chrome.tabs.query({})) {
      if (t.id !== undefined && !t.discarded) ids.push(t.id);
    }
    poseTabs = ids;
  } catch {
    poseTabs = [];
  }
};

const poseFromHost = (raw: unknown): { q: number[]; t: number } | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as { q?: unknown; t?: unknown };
  if (!Array.isArray(m.q) || m.q.length !== 4) return null;
  const q = m.q as number[];
  if (!q.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  if (typeof m.t !== 'number' || !Number.isFinite(m.t)) return null;
  // 页面用同一个 poseBasis 换算朝向：它认不了的四元数（长度为零）在这里也不算一帧姿态，
  // 免得帧率在数、页面却一帧都没用上
  if (!poseBasis(q)) return null;
  return { q: [...q], t: m.t };
};

// 每个标签最多一条姿态在路上：上一条还没回（标签被冻结、渲染进程忙）时只记下最新一帧，
// 回来之后补发这一帧。被冻结的标签因此最多压着一条消息，不会每秒在浏览器主进程里多出几十条。
const poseInFlight = new Set<number>();
const posePending = new Map<number, WsPoseMessage>();
const sendPoseTo = (id: number, message: WsPoseMessage): void => {
  if (poseInFlight.has(id)) { posePending.set(id, message); return; }
  poseInFlight.add(id);
  // 没有内容脚本的标签（chrome://、扩展页）会 reject，静默跳过
  chrome.tabs.sendMessage(id, message).catch(() => undefined).finally(() => {
    poseInFlight.delete(id);
    const next = posePending.get(id);
    if (next) { posePending.delete(id); sendPoseTo(id, next); }
  });
};

const postPose = (message: WsPoseMessage): void => {
  for (const id of poseTabs) sendPoseTo(id, message);
};

const broadcastPose = (pose: { q: number[]; t: number }): void => {
  latestPose = pose;
  postPose({ type: 'ws-pose', q: [...pose.q], t: pose.t });
};

const broadcastReset = (): void => {
  latestPose = null;
  const reset: WsPoseMessage = { type: 'ws-pose', q: null, t: 0 };
  postPose(reset);
  // 再刷新一次标签列表，补上缓存里没有的标签。这期间开关又被打开、并且已经有新姿态的话，
  // 补发的是新姿态；没有新姿态就仍然是复位，页面不会停在旧朝向上
  void refreshPoseTabs().then(() => {
    postPose(latestPose ? { type: 'ws-pose', q: [...latestPose.q], t: latestPose.t } : reset);
  });
};

// 取消排着的重试，并让当前端口退休：先摘掉 poseConn 再断开，
// 之后这个端口上再来的帧和断开回调都对不上 poseConn，不会改状态。
// 这条连接留下的最近一帧姿态一起作废：新开的标签页不该拿到上一条连接的朝向
const stopPosePort = (): void => {
  if (poseTimer !== null) {
    clearTimeout(poseTimer);
    poseTimer = null;
  }
  const conn = poseConn;
  poseConn = null;
  latestPose = null;
  if (conn) {
    try { conn.port.disconnect(); } catch { /* 已经断开 */ }
  }
};

const schedulePoseRetry = (): void => {
  if (!poseEnabled || poseTimer !== null) return;
  const delay = POSE_RETRY_MS[poseRetry];
  if (delay === undefined) return;   // 两次短重试用完：不再排定时器
  poseRetry++;
  poseTimer = setTimeout(() => {
    poseTimer = null;
    connectPose();
  }, delay);
};

const connectPose = (): void => {
  // 只在查明是 macOS 之后连；平台还没查到时不猜
  if (!poseEnabled || poseMac !== true || poseConn) return;
  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (err) {
    poseFailure = err instanceof Error ? err.message : String(err);
    schedulePoseRetry();
    return;
  }
  const conn: PoseConn = { port, openedAt: performance.now(), host: null, lastPoseAt: null, stamps: [] };
  poseConn = conn;
  port.onMessage.addListener((raw: unknown) => {
    if (poseConn !== conn) return;   // 已退休的端口：迟到的帧不算数
    if (typeof raw === 'object' && raw !== null && 'type' in raw && raw.type === 'status') {
      // 状态帧：版本或字段不合约定就整帧忽略，保留上一帧合法的状态
      const status = parseHostStatus(raw);
      if (status) conn.host = status;
      return;
    }
    const pose = poseFromHost(raw);
    if (!pose) return;
    const now = performance.now();
    conn.lastPoseAt = now;
    conn.stamps.push(now);
    while ((conn.stamps[0] ?? now) < now - 1000) conn.stamps.shift();
    poseRetry = 0;   // 真的收到姿态帧才算连上，重置重试
    broadcastPose(pose);
  });
  port.onDisconnect.addListener(() => {
    // 先读 lastError：不读的话 Chrome 会记一条 Unchecked runtime.lastError
    const message = chrome.runtime.lastError?.message ?? '';
    if (poseConn !== conn) return;   // 已退休的端口：不改状态，也不排重试
    poseConn = null;
    latestPose = null;
    poseFailure = message;
    schedulePoseRetry();
  });
};

// 同一个值再来一次不做任何事：两次短重试用完之后，不该由一次无关的调用悄悄补连
const setHeadTracking = (on: boolean): void => {
  if (on === poseEnabled) return;
  poseEnabled = on;
  poseRetry = 0;
  if (on) {
    void refreshPoseTabs();
    connectPose();
  } else {
    stopPosePort();
    poseFailure = null;
    broadcastReset();
  }
};

// 按存着的设置对齐的那几步排成一条链，按先后生效；链上的每一环都接住拒绝，调用点可以直接 void
let headChain: Promise<void> = Promise.resolve();
const queueHead = (step: () => Promise<void>): Promise<void> => {
  headChain = headChain.then(step, step).catch(() => undefined);
  return headChain;
};
// 每收到一次开关变动事件加一：比它早开始的设置读取作废，事件带来的值更新
let headEpoch = 0;

// 查一次是不是 macOS；查不到就保持未知、不连，记下原因，下一次再查
const ensurePlatform = async (): Promise<void> => {
  if (poseMac !== null) return;
  try {
    poseMac = (await chrome.runtime.getPlatformInfo()).os === 'mac';
  } catch (err) {
    posePlatformError = clampDiag(`查不到运行平台：${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  posePlatformError = null;
  // 开关开着、之前因为平台未知没有连成的，现在补上
  if (poseEnabled) connectPose();
};

// 按存着的设置对齐：service worker 每次起来、浏览器启动、弹窗要求重连时用。读设置失败时保持现状
const syncHeadTrackingSetting = (): Promise<void> => queueHead(async () => {
  await ensurePlatform();
  const epoch = headEpoch;
  const { headTracking } = await getSettings();
  if (epoch === headEpoch) setHeadTracking(headTracking);
});

// 设置变动事件：直接用事件带来的新旧值，当场生效，不排在还没读完的设置读取后面，也不再读一次 storage
// （读失败就会漏掉这次关闭）。开关本身没变（改的是域名列表之类）就什么也不做
const applyHeadTrackingChange = (was: boolean, on: boolean): void => {
  if (was === on) return;
  headEpoch++;
  // 关掉时后台若是刚被这个事件叫醒的，它本来就没在连，但页面可能还停在回收之前的朝向上
  if (!on && !poseEnabled) broadcastReset();
  else setHeadTracking(on);
  if (on) void queueHead(ensurePlatform);
};

// 只由此刻观察到的事实算出状态（判定规则在 shared.ts 的 headStatusOf）：端口开着不等于在工作
const headStatusNow = (): HeadStatus => {
  const now = performance.now();
  const conn = poseConn;
  const status = headStatusOf({
    enabled: poseEnabled,
    mac: poseMac,
    connected: conn !== null,
    failure: poseFailure,
    connectedMs: conn ? now - conn.openedAt : 0,
    host: conn ? conn.host : null,
    poseAgeMs: conn && conn.lastPoseAt !== null ? now - conn.lastPoseAt : null,
    hz: conn ? conn.stamps.filter((at) => at >= now - 1000).length : 0,
  });
  // 平台没查到时还没有连过：把原因带上，状态行下面那一行会显示它，旁边有「重新检测」
  return poseEnabled && posePlatformError !== null ? { ...status, error: posePlatformError } : status;
};

// popup 每秒问一次：只读，不重连。先等排着的设置同步跑完，刚被唤醒时回的才是按设置算的状态
const readHead = async (): Promise<HeadStatus> => {
  await headChain;
  return headStatusNow();
};

// 重连一次。两种来路：
// - 用户点「重新检测」（auto 为假）：当前端口退休、排着的重试取消、上次的失败原因作废、重试次数清零，立刻重连；
// - 弹窗打开或开关刚勾上（auto 为真）：此刻有打开的端口、或者排着短重试，就什么都不做，只回状态。
//   连着的不动：重启本机程序会打断正在工作的追踪，也会打断屏幕上正等着用户点的系统授权弹窗；
//   排着重试的也不动：刚失败过一次，马上会自己再试，不必多连一次。
// 先退休再对齐设置，最后只在一处发起连接：一次重试最多拉起一次本机程序
const retryHead = async (auto: boolean): Promise<HeadStatus> => {
  if (auto) {
    await headChain;   // 刚被唤醒时，等顶层那次按设置的连接先有结果
    if (poseConn || poseTimer !== null) return headStatusNow();
  }
  stopPosePort();
  poseFailure = null;
  poseRetry = 0;
  await syncHeadTrackingSetting();
  // 排着重试说明对齐设置时已经连过一次并且失败了，不再连第二次
  if (poseEnabled && !poseConn && poseTimer === null) connectPose();
  return headStatusNow();
};

/* ================= 页面一侧的确认（弹窗里的工作状态） =================
   后台给标签发过方位、在往标签广播姿态，都只说明后台做了什么；页面里的声音有没有真的被放到那里、
   听者朝向有没有真的在动，要页面自己报。做法是弹窗来问时，后台用 chrome.scripting.executeScript 到页面的
   MAIN world 里读一次 main-core 的自述（window.__wsReport）：
   - 用的是已有的 scripting 权限和 <all_urls>，与全局暂停同一个机制，不新增权限；
   - 只在弹窗开着时每秒读一次，页面平时不往外推任何东西，姿态那条每秒 25 到 60 帧的通道一点没动；
   - 读的就是声音所在的那个世界，中间不经过 content script，所以扩展重新加载后还没刷新的页面也照实报
     （它收不到新的方位，报出来的就是「没有收到位置」）；
   - 页面进不去（chrome://）、卡住不回、或者还是没有自述的旧版本时，限时之后一律当作没有回答，不猜。 */

/** 等一个页面回答的上限。比弹窗的轮询间隔短：一个页面不回答，不该让整份状态迟到 */
const PROBE_TIMEOUT_MS = 600;
/** 浏览器拒绝了读取：扩展进不去这个页面（chrome://、应用商店这类），和「页面没有回答」分开说 */
const PROBE_BLOCKED = 'blocked';
type ProbeResult = PageReport | null | typeof PROBE_BLOCKED;

// 还没有结果的那一次读取：页面卡住时不再往它身上叠新的注入。已经等过一次上限的（late），
// 之后的询问直接当作没有回答，不再挂新的等待，直到那次读取结束、表项被删掉
interface Probe { run: Promise<ProbeResult>; late: boolean }
const probing = new Map<number, Probe>();

const probePage = (tabId: number): Promise<ProbeResult> => {
  let probe = probing.get(tabId);
  if (probe?.late) return Promise.resolve(null);
  if (!probe) {
    const run: Promise<ProbeResult> = chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: (): unknown => (typeof window.__wsReport === 'function' ? window.__wsReport() : null),
    }).then((frames) => parsePageReport(frames[0]?.result), () => PROBE_BLOCKED);   // 进不去的页面、已关闭的标签
    const entry: Probe = { run, late: false };
    probing.set(tabId, entry);
    void run.then(() => { if (probing.get(tabId) === entry) probing.delete(tabId); });
    probe = entry;
  }
  const waiting = probe;
  const { promise, resolve } = Promise.withResolvers<ProbeResult>();
  const timer = setTimeout(() => { waiting.late = true; resolve(null); }, PROBE_TIMEOUT_MS);
  void waiting.run.then((report) => { clearTimeout(timer); resolve(report); });
  return promise;
};

// 收一遍事实并算出状态。activeTab 是弹窗所在窗口的当前标签（弹窗自己查了报上来），没有就是 null。
// 判定规则都在 shared.ts（spatialStatusOf、headPageOf），这里只负责把事实收齐
const collectPageStatus = async (activeTab: number | null): Promise<PageStatusReply> => {
  // 头部追踪的状态在读页面之前取一次：它决定要不要读当前标签
  const head = headStatusNow();
  const [{ settings, audible, plan }, current] = await Promise.all([
    planNow(),
    activeTab === null ? Promise.resolve(null) : chrome.tabs.get(activeTab).catch(() => null),
  ]);
  const ids = new Set<number>();
  for (const t of audible) if (t.id !== undefined) ids.add(t.id);
  // 当前标签只在后台正在收姿态时才去读：别的时候它的报告用不上
  if (head.state === 'streaming' && current?.id !== undefined && !current.discarded) ids.add(current.id);
  const reports = new Map<number, ProbeResult>();
  await Promise.all([...ids].map(async (id) => { reports.set(id, await probePage(id)); }));
  // 读完页面再取一次：等页面的这段时间里姿态停了的话，不拿等之前的「在收」去配页面的报告
  const headAfter = headStatusNow();

  const seen = (t: chrome.tabs.Tab): PageSeen => {
    const got = t.id === undefined ? null : reports.get(t.id) ?? null;
    return {
      web: pageHost(t.url ?? t.pendingUrl) !== null && got !== PROBE_BLOCKED,
      report: got === PROBE_BLOCKED ? null : got,
    };
  };
  // 后台最近一次实际发给它的方位（lastPlaced）：-1 是直连，没有记录就不带
  const sent = (id: number | undefined): { sent?: number | null } => {
    const v = id === undefined ? undefined : lastPlaced.get(id);
    return v === undefined ? {} : { sent: v === PLACE_OFF ? null : v };
  };
  return {
    spatial: spatialStatusOf({
      enabled: settings.spatial,
      tabs: audible.flatMap((t) => {
        const p = plan.find((x) => x.id === t.id);
        return p ? [{ plan: p, title: tabTitleOf(t.title, t.url), current: t.id === activeTab, ...seen(t), ...sent(t.id) }] : [];
      }),
    }),
    head: headPageOf({ head: headAfter.state === 'streaming' && headAfter.hz ? head : headAfter, tab: current ? seen(current) : null }),
  };
};

/** 页面报告与分配对不上时，隔这么久再收一遍：方位消息在路上、位置还在平滑移动，都在这段时间里落定 */
const PROBE_SETTLE_MS = 250;

// popup 每秒问一次：只读。发声的标签刚增减、开关刚改过的那一瞬间，方位还在送往页面的路上，
// 这时读到的「没有收到位置」「不在分配的方位上」是过渡，不是故障；隔一小会儿再收一遍，报后一遍的结果。
// 一直对不上的照实报出来，只是每次多等这一小会儿
const readPageStatus = async (activeTab: number | null): Promise<PageStatusReply> => {
  await headChain;   // 刚被唤醒时，先等按设置的那次对齐跑完
  const first = await collectPageStatus(activeTab);
  const moving = first.spatial.tabs.some((t) => t.confirm.kind === 'no' &&
    (t.confirm.reason === 'not-placed' || t.confirm.reason === 'elsewhere' || t.confirm.reason === 'stuck'));
  if (!moving) return first;
  await new Promise((r) => setTimeout(r, PROBE_SETTLE_MS));
  return collectPageStatus(activeTab);
};

void refreshPoseTabs();
void syncHeadTrackingSetting();

/* ================= 工具栏图标 ================= */

const ICON_TITLE: Record<IconState, string> = {
  normal: 'whited sepulchre',
  listed: 'whited sepulchre · 当前域名在列表中',
  muted: 'whited sepulchre · 全局暂停中',
};

const iconPaths = (state: IconState): Record<string, string> => ({
  16: `icons/${state}-16.png`,
  32: `icons/${state}-32.png`,
  48: `icons/${state}-48.png`,
  128: `icons/${state}-128.png`,
});

// 每个窗口的活动标签按自己的域名设图标；全局（无 tabId）图标只跟暂停状态走，
// 这样暂停期间新开的标签在第一次刷新之前也是静音样式
// 最近一次给每个标签设的图标状态（-1 是全局图标），排查和 smoke 测试用
const iconLog = new Map<number, IconState>();

const refreshIcons = async (): Promise<void> => {
  const [{ hosts }, pause] = await Promise.all([getSettings(), getPause()]);
  const base: IconState = pause.paused ? 'muted' : 'normal';
  iconLog.clear();
  iconLog.set(-1, base);
  const jobs: Promise<void>[] = [
    chrome.action.setIcon({ path: iconPaths(base) }),
    chrome.action.setTitle({ title: ICON_TITLE[base] }),
  ];
  for (const t of await chrome.tabs.query({ active: true })) {
    if (t.id === undefined) continue;
    const host = pageHost(t.url ?? t.pendingUrl);
    const state = iconState(pause.paused, host !== null && inList(host, hosts));
    iconLog.set(t.id, state);
    jobs.push(chrome.action.setIcon({ tabId: t.id, path: iconPaths(state) }));
    jobs.push(chrome.action.setTitle({ tabId: t.id, title: ICON_TITLE[state] }));
  }
  await Promise.allSettled(jobs);
};

// 一串事件常常挨着来（切窗口 = 失焦 + 得焦 + 激活），合并成一次刷新
let iconTimer: ReturnType<typeof setTimeout> | null = null;
const scheduleIcons = (): void => {
  if (iconTimer !== null) clearTimeout(iconTimer);
  iconTimer = setTimeout(() => { iconTimer = null; void refreshIcons(); }, 30);
};

/* ================= 列表：加入 / 移出当前域名 ================= */

const handleList = async (action: 'add' | 'remove', rawHost: string): Promise<ListResult> => {
  const host = normalizeHostLine(rawHost);
  if (!HOST_RE.test(host)) return { ok: false, error: 'bad-host', host };
  const s = await getSettings();
  const hosts = action === 'add' ? addHost(s.hosts, host) : removeHost(s.hosts, host);
  await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...s, hosts } });
  await refreshIcons();
  return { ok: true, host, listed: inList(host, hosts) };
};

chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  if (typeof message !== 'object' || message === null) return;
  const msg = message as { type?: unknown; host?: unknown; auto?: unknown; tab?: unknown };
  const host = typeof msg.host === 'string' ? msg.host.replace(/^www\./, '') : '';

  let run: Promise<CollapseResult | RestoreResult | PauseResult | ListResult | SpatialReply | HeadStatus | PageStatusReply> | null = null;
  if (msg.type === 'collapse') run = handleCollapse(host);
  else if (msg.type === 'restore') run = restoreLast();
  else if (msg.type === 'pause-toggle') run = togglePause();
  else if (msg.type === 'list-add') run = handleList('add', host);
  else if (msg.type === 'list-remove') run = handleList('remove', host);
  else if (msg.type === 'spatial-hello') {
    // 谁发的就回谁的方位：sender.tab 只有内容脚本发来的消息才有
    const tabId = sender.tab?.id;
    run = tabId === undefined
      ? Promise.resolve<SpatialReply>({ ok: false, on: false, az: 0, error: 'no-tab' })
      : handleSpatialHello(tabId);
  } else if (msg.type === 'head-status' || msg.type === 'head-retry' || msg.type === 'page-status') {
    // 只认扩展自己的页面（popup）：内容脚本所在的网页进程不该能让后台重启本机程序，也不该能让后台去读别的标签
    if (sender.url?.startsWith(chrome.runtime.getURL('')) !== true) return;
    if (msg.type === 'page-status') run = readPageStatus(typeof msg.tab === 'number' && Number.isInteger(msg.tab) ? msg.tab : null);
    else run = msg.type === 'head-retry' ? retryHead(msg.auto === true) : readHead();
  }
  if (!run) return;

  run.then(
    (res) => reply(res),
    (err: unknown) => reply({ ok: false, error: String((err as Error)?.message ?? err) }),
  );
  return true;   // 异步回复
});

/* ================= 响度心跳板 =================
   每个建了音频图的页面经一条长连接每 100 ms 送一拍心跳。板子只在这里的内存里维护：只有一个写者，
   条目不会被别的标签的旧读覆盖，也不写盘。推送按 BOARD_PUSH_MS 合并，只推给最近还在送心跳的页面：
   被冻结的页面不再送心跳，也就不会有推送压在它的渲染进程里。service worker 被回收时端口断开，
   页面下一拍重连，板子在一拍之内重新填满。 */
const BOARD_PORT = 'lc-board';   // 与 content.ts 的 BOARD_PORT 一致
const BOARD_TTL_MS = 5000;
const BOARD_LIVE_MS = 2000;
const BOARD_PUSH_MS = 200;

interface BoardSlot { entry: BoardEntry; port: chrome.runtime.Port; seen: number }
const board = new Map<string, BoardSlot>();
const boardPorts = new Map<chrome.runtime.Port, number>();   // 端口 -> 最近一拍心跳的时间
let boardTimer: ReturnType<typeof setInterval> | null = null;

const boardSnapshot = (now: number): Record<string, BoardEntry> => {
  const out: Record<string, BoardEntry> = {};
  for (const [id, slot] of board) {
    if (now - slot.seen > BOARD_TTL_MS) board.delete(id);
    else out[id] = slot.entry;
  }
  return out;
};

const pushBoard = (): void => {
  const now = Date.now();
  const snap = boardSnapshot(now);
  for (const [port, last] of boardPorts) {
    if (now - last > BOARD_LIVE_MS) continue;
    try { port.postMessage({ board: snap }); } catch { boardPorts.delete(port); }
  }
  if (boardPorts.size === 0 && boardTimer !== null) {
    clearInterval(boardTimer);
    boardTimer = null;
  }
};

const beatEntry = (m: unknown): BoardEntry | null => {
  if (m === null || typeof m !== 'object' || !('entry' in m)) return null;
  const e: unknown = m.entry;
  if (e === null || typeof e !== 'object' || !('id' in e) || !('db' in e) || !('ts' in e)) return null;
  const { id, db, ts } = e;
  if (typeof id !== 'string' || typeof db !== 'number' || typeof ts !== 'number') return null;
  const playing = 'playing' in e && typeof e.playing === 'number' ? e.playing : undefined;
  return { id, db, ts, ...(playing !== undefined ? { playing } : {}) };
};

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== BOARD_PORT) return;
  boardPorts.set(port, Date.now());
  if (boardTimer === null) boardTimer = setInterval(pushBoard, BOARD_PUSH_MS);
  port.onMessage.addListener((m: unknown) => {
    const entry = beatEntry(m);
    if (!entry) return;
    const now = Date.now();
    boardPorts.set(port, now);
    board.set(entry.id, { entry, port, seen: now });
  });
  port.onDisconnect.addListener(() => {
    boardPorts.delete(port);
    for (const [id, slot] of board) if (slot.port === port) board.delete(id);
  });
  try { port.postMessage({ board: boardSnapshot(Date.now()) }); } catch { boardPorts.delete(port); }
});

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    if (details.reason === 'install') {
      try { await seedSettings(); } catch { /* sync 不可用时退回默认值 */ }
    }
    // 旧版把心跳板写在 storage.local 里，现在只在内存里：删掉磁盘上留下的那一份
    try { await chrome.storage.local.remove('lc:board'); } catch { /* 没有就算了 */ }
    await syncPatchScript();
    await refreshIcons();
  })().catch(() => undefined);
});
chrome.runtime.onStartup.addListener(() => { void syncPatchScript(); scheduleIcons(); void syncHeadTrackingSetting(); });
chrome.storage.onChanged.addListener((changes, area) => {
  // 设置里的空间音频开关改了要立刻生效
  if (area === 'sync' && SETTINGS_KEY in changes) {
    void syncPatchScript();
    scheduleIcons();
    void syncSpatial();
    // 头部追踪：打开才连 host；关掉立刻断开并让所有页面把 listener 复位
    const change = changes[SETTINGS_KEY];
    applyHeadTrackingChange(parseSettings(change?.oldValue).headTracking, parseSettings(change?.newValue).headTracking);
  }
  if (area === 'session' && PAUSE_KEY in changes) scheduleIcons();
  // 弹窗里拖动或复位了某个标签的声音位置
  if (area === 'session' && MANUAL_KEY in changes) void syncSpatial();
});

chrome.tabs.onCreated.addListener(() => { void refreshPoseTabs(); });
chrome.tabs.onActivated.addListener(scheduleIcons);
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.url !== undefined || info.status === 'loading') {
    scheduleIcons();
    void refreshPoseTabs();
  }
  if (info.audible !== undefined) void syncSpatial();
});
// 关掉的标签要腾出它的位置，也让剩下的标签重排一次；它的手动位置一起丢掉（标签 id 不会再用到）
chrome.tabs.onRemoved.addListener((tabId) => {
  lastPlaced.delete(tabId);
  void refreshPoseTabs();
  void syncSpatial();
  void forgetManual(tabId);
});
// 声音的方向跟着窗口走：窗口移动或改大小、标签被拖进别的窗口（或拖出来成为新窗口）、窗口开关、显示器插拔或重新排列
chrome.windows.onBoundsChanged.addListener(() => { void syncSpatial(); });
chrome.windows.onCreated.addListener(() => { void syncSpatial(); });
chrome.windows.onRemoved.addListener(() => { void syncSpatial(); });
chrome.tabs.onAttached.addListener(() => { void syncSpatial(); });
try { chrome.system.display.onDisplayChanged.addListener(() => { void syncSpatial(); }); } catch { /* 没有 system.display 权限 */ }
chrome.windows.onFocusChanged.addListener(scheduleIcons);
// 最小化的窗口还原时不一定有 onBoundsChanged，它会得到焦点：顺手重算一次（位置没变时不发消息）
chrome.windows.onFocusChanged.addListener(() => { void syncSpatial(); });
// service worker 每次被唤醒都对一遍图标（重启后 tab 级图标可能已丢）
scheduleIcons();

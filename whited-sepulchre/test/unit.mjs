// 纯逻辑单测：在 node vm 里加载编译后的 shared.js，用假的媒体元素跑暂停/恢复状态机
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { applySimStatus, createFrameParser, encodeFrame, initialStatus, quatFromYawPitchRoll, statusAllowsPose } from '../tools/sim-pose.mjs';

const ROOT = new URL('..', import.meta.url).pathname;

class FakeMedia {
  constructor(name, paused) { this.name = name; this.paused = paused; this.ended = false; this.listeners = new Map(); }
  pause() { this.paused = true; }
  play() { const was = this.paused; this.paused = false; if (was) this.emit('play'); return Promise.resolve(); }
  addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
  removeEventListener(t, fn) { this.listeners.get(t)?.delete(fn); }
  emit(t) { for (const fn of [...(this.listeners.get(t) ?? [])]) fn(); }
}

export const loadShared = (extraGlobals = {}) => {
  const ctx = createContext({ URL, setTimeout, clearTimeout, Promise, Map, Set, console, ...extraGlobals });
  runInContext(readFileSync(`${ROOT}shared.js`, 'utf8'), ctx);
  // const 声明不挂在 global 上，借一段脚本把它们取出来
  return runInContext('({ inList, listEntry, sameSite, hostOf, pageHost, normalizeHostLine, addHost, removeHost, iconState, parseSettings, parsePause, spatialAzimuths, poseBasis, parseHostStatus, headStatusOf, parsePageReport, spatialConfirmOf, spatialStatusOf, spatialPlan, spreadAzimuths, windowAzimuth, parseManual, refDisplayOf, displayAt, headPageOf, azLabel, spatialLineOf, spatialRowsOf, spatialConfirmLine, headPageLine, tabTitleOf, wsMediaSweep })', ctx);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const runUnit = async (check) => {
  const S = loadShared();

  // —— 域名规范化：popup 的“加入”按钮与 inList 必须同一套规则 ——
  check('pageHost 去掉 www. 且只认 http(s)',
    S.pageHost('https://www.Example.COM/a?b') === 'example.com' &&
    S.pageHost('http://sub.example.com:8080/') === 'sub.example.com' &&
    S.pageHost('chrome://extensions') === null && S.pageHost(undefined) === null);
  check('inList：www. 两边都可写，子域名算在上级条目里（与补丁 *://*.h/* 一致）',
    S.inList('example.com', ['www.example.com']) && S.inList('www.example.com', ['example.com']) &&
    S.inList('jp.example.com', ['example.com']) && S.inList('a.b.example.com', ['www.example.com']) &&
    !S.inList('example.com', ['jp.example.com']) && !S.inList('badexample.com', ['example.com']) &&
    !S.inList('example.org', ['example.com']) && S.inList('JP.Example.COM', ['example.com']));
  check('listEntry 返回命中的那一条', S.listEntry('jp.example.com', ['b.org', 'www.example.com']) === 'www.example.com' &&
    S.listEntry('x.io', ['b.org']) === null);
  {
    const hosts = ['www.example.com', 'b.org'];
    const added = S.addHost(hosts, S.pageHost('https://example.com/x'));
    const fresh = S.addHost(hosts, S.pageHost('https://www.new.io/'));
    const removed = S.removeHost(hosts, S.pageHost('https://www.example.com/'));
    const sub = S.addHost(hosts, S.pageHost('https://jp.example.com/'));
    const subRemoved = S.removeHost(hosts, S.pageHost('https://jp.example.com/'));
    check('子域名：已被上级条目覆盖不重复加入，在子域名上移除即移除上级条目',
      sub.length === 2 && subRemoved.length === 1 && subRemoved[0] === 'b.org', { sub, subRemoved });
    check('加入按钮：已在列表中不重复，新域名去 www. 后追加，移除按 inList 命中',
      added.length === 2 && fresh.at(-1) === 'new.io' && S.inList('new.io', fresh) &&
      removed.length === 1 && removed[0] === 'b.org', { added, fresh, removed });
  }
  check('normalizeHostLine 与 pageHost 结果一致',
    S.normalizeHostLine(' https://WWW.Example.com:443/path ') === S.pageHost('https://www.example.com/path'));

  // —— 图标状态优先级：静音 > 列表内 > 普通 ——
  check('图标优先级 muted > listed > normal',
    S.iconState(true, true) === 'muted' && S.iconState(true, false) === 'muted' &&
    S.iconState(false, true) === 'listed' && S.iconState(false, false) === 'normal');

  check('parseSettings 兜底', JSON.stringify(S.parseSettings({ hosts: ['a.com', 3], mode: 'collapse' })) ===
    JSON.stringify({ hosts: ['a.com'], escScope: 'current', mode: 'collapse', spatial: true, headTracking: false, spatialRef: '' }));
  check('parseSettings：老版本设置里没有 spatial 时补默认值（开），显式的 false 原样保留',
    S.parseSettings({ hosts: [] }).spatial === true && S.parseSettings({ hosts: [], spatial: false }).spatial === false &&
    S.parseSettings({ hosts: [], spatial: 'yes' }).spatial === true);

  // —— 头部追踪：默认关；缺字段、非法值补默认，显式 true/false 原样保留 ——
  check('parseSettings：headTracking 缺字段补默认（关）、非法值当关、显式布尔原样保留',
    S.parseSettings({ hosts: [] }).headTracking === false &&
    S.parseSettings({ hosts: [], headTracking: true }).headTracking === true &&
    S.parseSettings({ hosts: [], headTracking: false }).headTracking === false &&
    S.parseSettings({ hosts: [], headTracking: 'yes' }).headTracking === false &&
    S.parseSettings({ hosts: [], headTracking: 1 }).headTracking === false);

  // —— 四元数 -> forward/up：不推欧拉角，直接旋规范基向量 ——
  {
    const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
    const nearVec = (v, want, eps = 1e-6) =>
      Array.isArray(v) && v.length === 3 && v.every((x, i) => near(x, want[i], eps));
    const B = S.poseBasis;
    const half = Math.SQRT1_2;
    const id = B([1, 0, 0, 0]);
    const yaw90 = B([half, 0, half, 0]);
    const pitch90 = B([half, half, 0, 0]);
    const roll90 = B([half, 0, 0, half]);
    check('四元数换算：identity 的 forward=(0,0,-1)、up=(0,1,0)',
      Boolean(id) && nearVec(id.forward, [0, 0, -1]) && nearVec(id.up, [0, 1, 0]), id);
    check('四元数换算：绕 +Y 90° 的 forward=(-1,0,0)、up 不变',
      Boolean(yaw90) && nearVec(yaw90.forward, [-1, 0, 0]) && nearVec(yaw90.up, [0, 1, 0]), yaw90);
    check('四元数换算：绕 +X 90° 的 forward=(0,1,0)、up=(0,0,1)',
      Boolean(pitch90) && nearVec(pitch90.forward, [0, 1, 0]) && nearVec(pitch90.up, [0, 0, 1]), pitch90);
    check('四元数换算：绕 +Z 90° 时 forward 不变、up=(-1,0,0)',
      Boolean(roll90) && nearVec(roll90.forward, [0, 0, -1]) && nearVec(roll90.up, [-1, 0, 0]), roll90);
    const scaled = B([2, 0, 0, 0]);
    check('四元数换算：长度不为 1 时先归一化（[2,0,0,0] 等价 identity）',
      Boolean(scaled) && nearVec(scaled.forward, [0, 0, -1]) && nearVec(scaled.up, [0, 1, 0]), scaled);
    check('四元数换算：坏输入返回 null（非数组、长度不对、NaN、零四元数）',
      B(null) === null && B([1, 0, 0]) === null && B([1, 0, 0, Number.NaN]) === null &&
      B([0, 0, 0, 0]) === null && B('q') === null);
  }

  // —— 模拟 host 的 yaw 方向：正角度 = 头向右转（forward 转向 +X） ——
  {
    const B = S.poseBasis;
    const q0 = quatFromYawPitchRoll(0, 0, 0);
    const qr = quatFromYawPitchRoll(90, 0, 0);
    const b0 = B(q0);
    const br = B(qr);
    check('模拟姿态：yaw=0 是单位四元数，yaw=+90° 时 forward≈(+1,0,0)（向右转）',
      Boolean(b0) && Boolean(br) && Math.abs(b0.forward[0]) < 1e-6 &&
      Math.abs(br.forward[0] - 1) < 1e-6 && Math.abs(br.forward[2]) < 1e-6, { q0, qr, br });
  }

  // —— Native Messaging 帧：4 字节小端长度 + UTF-8 JSON，逐字节喂也要正确切帧 ——
  {
    const got = [];
    const parser = createFrameParser((m) => got.push(m));
    const frames = [
      { cmd: 'zero' },
      { cmd: 'stop' },
      { seq: 1, t: 0.1, q: [1, 0, 0, 0], yaw: 0, pitch: 0, roll: 0 },
    ];
    const wire = Buffer.concat(frames.map(encodeFrame));
    for (const byte of wire) parser(Buffer.from([byte]));
    check('原生帧解析：逐字节喂入（头与 JSON 都跨 chunk）仍解析出全部帧',
      JSON.stringify(got) === JSON.stringify(frames), got);
  }
  {
    const got = [];
    const parser = createFrameParser((m) => got.push(m));
    const a = encodeFrame({ cmd: 'zero' });
    const b = encodeFrame({ cmd: 'stop' });
    parser(Buffer.concat([a, b.subarray(0, 3)]));   // 第二帧只有长度头的一半
    parser(b.subarray(3, 8));                        // 继续到 JSON 中间
    parser(b.subarray(8));                           // 收尾
    check('原生帧解析：一个 chunk 里多帧 + 下一帧被切成三段',
      JSON.stringify(got) === JSON.stringify([{ cmd: 'zero' }, { cmd: 'stop' }]), got);
  }

  // —— 头部追踪的状态帧：按版本和字段校验，不合约定的整帧不认 ——
  {
    const ok = { type: 'status', v: 1, source: 'motion', auth: 'notDetermined', available: true, headphones: null, error: null };
    const parsed = S.parseHostStatus({ ...ok, future: { anything: 1 } });
    check('状态帧：契约里的例子被接受，不认识的多余字段不影响结果',
      JSON.stringify(parsed) === JSON.stringify({ source: 'motion', auth: 'notDetermined', available: true, headphones: null, error: null }),
      parsed);
    const bad = [
      { ...ok, v: 2 }, { ...ok, v: '1' }, { ...ok, type: 'pose' }, { ...ok, source: 'gyro' }, { ...ok, auth: 'maybe' },
      { ...ok, available: 'yes' }, { ...ok, headphones: 1 }, { ...ok, error: 7 }, { ...ok, q: [1, 0, 0, 0], t: 1 },
      { type: 'status', v: 1 }, null, 'status', [ok],
    ];
    check('状态帧：版本不是 1、取值不在约定内、类型不对、缺字段或带着姿态帧的 q 的一律不认',
      bad.every((b) => S.parseHostStatus(b) === null), bad.map((b) => S.parseHostStatus(b) === null));
    const long = S.parseHostStatus({ ...ok, error: `多行\n错误 ${'x'.repeat(400)}` });
    const emoji = S.parseHostStatus({ ...ok, error: '😀'.repeat(150) });
    check('状态帧：error 压成一行并限制在 200 字符以内；没超长的原样保留，不添省略号、不切坏表情符号',
      Boolean(long) && Array.from(long.error).length === 200 && long.error.endsWith('…') && !/\n/.test(long.error) &&
      long.error.startsWith('多行 错误') && emoji?.error === '😀'.repeat(150),
      { length: long?.error.length, emoji: emoji?.error.length });
    // 模拟 host 自己发的状态帧也得过这道校验，不然端到端测的就不是契约
    check('模拟 host 的状态帧符合同一份约定', S.parseHostStatus(initialStatus())?.source === 'sim' &&
      S.parseHostStatus(applySimStatus(initialStatus(), { source: 'motion', auth: 'denied', headphones: false, error: 'e' }))?.auth === 'denied' &&
      applySimStatus(initialStatus(), { source: 'motion' }).source === 'motion' && applySimStatus(initialStatus(), { source: 'x' }).source === 'sim');
    check('模拟 host：被拒绝授权、数据不可用或耳机断开时不发姿态，状态没变不算变化',
      statusAllowsPose(initialStatus()) && !statusAllowsPose(applySimStatus(initialStatus(), { auth: 'denied' })) &&
      !statusAllowsPose(applySimStatus(initialStatus(), { available: false })) &&
      !statusAllowsPose(applySimStatus(initialStatus(), { headphones: false })) &&
      (() => { const s = initialStatus(); return applySimStatus(s, { auth: 'notRequired', bogus: 1 }) === s; })());
  }

  // —— 头部追踪的状态判定：只看观察到的事实，端口开着不等于在工作 ——
  {
    const base = { enabled: true, mac: true, connected: true, failure: null, connectedMs: 10000, host: null, poseAgeMs: null, hz: 0 };
    const host = { source: 'motion', auth: 'authorized', available: true, headphones: true, error: null };
    const st = (over) => S.headStatusOf({ ...base, ...over }).state;
    check('状态判定：开关关着是 off，不是 macOS 是 unsupported，都先于连接情况',
      st({ enabled: false, mac: false, failure: 'x' }) === 'off' && st({ mac: false, connected: false, failure: 'x' }) === 'unsupported' &&
      st({ mac: null, connected: false }) === 'connecting');
    const lost = (failure) => S.headStatusOf({ ...base, connected: false, failure });
    check('状态判定：没有连接时按 Chrome 给的断开原因分成找不到、没登记、没起来三种，原文带在 error 里；只是碰巧含有同样字眼的别的错误不算前两种',
      lost('Specified native messaging host not found.').state === 'no-host' &&
      lost('Access to the specified native messaging host is forbidden.').state === 'forbidden' &&
      lost('Failed to start native messaging host.').state === 'host-failed' &&
      lost('Native host has exited.').state === 'host-failed' && lost('').state === 'host-failed' &&
      lost('dyld: Library not found').state === 'host-failed' && lost('Operation forbidden by policy').state === 'host-failed' &&
      lost('Native host has exited.').error === 'Native host has exited.' && lost('').error === undefined,
      lost('Native host has exited.'));
    check('状态判定：连着但一帧姿态都没有时不算工作中（端口刚打开先算 connecting，过了宽限是 waiting；旧 host 没有状态帧也一样）',
      st({ connectedMs: 200 }) === 'connecting' && st({ connectedMs: 5000 }) === 'waiting' &&
      st({ host }) === 'waiting' && st({ host, connectedMs: 200 }) === 'connecting' &&
      st({ host: { ...host, auth: 'denied' }, connectedMs: 200 }) === 'unauthorized');
    const live = S.headStatusOf({ ...base, host: { ...host, source: 'sim' }, poseAgeMs: 40, hz: 25 });
    check('状态判定：3 秒内有姿态帧才是 streaming，带最近 1 秒的帧数；超过 3 秒退回按状态帧判断；host 刚报的错误在 streaming 时也带着',
      live.state === 'streaming' && live.hz === 25 && live.source === 'sim' && live.error === undefined &&
      st({ poseAgeMs: 2900, hz: 0 }) === 'streaming' && st({ poseAgeMs: 3100 }) === 'waiting' &&
      st({ host: { ...host, headphones: false }, poseAgeMs: 3100 }) === 'no-headphones' &&
      S.headStatusOf({ ...base, host: { ...host, error: 'boom' }, poseAgeMs: 500, hz: 3 }).error === 'boom', live);
    check('状态判定：没有姿态时依次看 数据不可用、被拒绝或受限、尚未授权、耳机没连上',
      st({ host: { ...host, available: false, auth: 'denied', headphones: false } }) === 'unavailable' &&
      st({ host: { ...host, auth: 'denied', headphones: false } }) === 'unauthorized' &&
      st({ host: { ...host, auth: 'restricted' } }) === 'unauthorized' &&
      st({ host: { ...host, auth: 'notDetermined', headphones: false } }) === 'needs-auth' &&
      st({ host: { ...host, headphones: false } }) === 'no-headphones' &&
      st({ host: { ...host, headphones: null, auth: 'unknown' } }) === 'waiting' &&
      S.headStatusOf({ ...base, host: { ...host, auth: 'denied', error: 'boom' } }).error === 'boom');
  }

  // —— 空间音频的方位分配：0 到 5 路查表，更多路数均匀铺开，都在 [-60, 60] 内 ——
  check('方位分配：0 到 5 路按定好的表（一路在正前，两路分居左右）',
    JSON.stringify(S.spatialAzimuths(0)) === '[]' &&
    JSON.stringify(S.spatialAzimuths(1)) === '[0]' &&
    JSON.stringify(S.spatialAzimuths(2)) === '[-30,30]' &&
    JSON.stringify(S.spatialAzimuths(3)) === '[-60,0,60]' &&
    JSON.stringify(S.spatialAzimuths(4)) === '[-60,-20,20,60]' &&
    JSON.stringify(S.spatialAzimuths(5)) === '[-60,-30,0,30,60]',
    { two: S.spatialAzimuths(2), four: S.spatialAzimuths(4) });

  {
    // 6 路及以上：首尾顶到 ±60，从 -60 到 60 等距（角度取到 0.1 度，所以允许 0.05 的取整误差）
    const even = (n) => {
      const a = S.spatialAzimuths(n);
      const ideal = (i) => -60 + (120 * i) / (n - 1);
      const steps = a.slice(1).map((v, i) => v - a[i]);
      return a.length === n && a[0] === -60 && a[n - 1] === 60 &&
        a.every((v, i) => Math.abs(v - ideal(i)) <= 0.05 + 1e-9) &&
        a.every((v, i) => i === 0 || v > a[i - 1]) &&
        Math.max(...steps) - Math.min(...steps) <= 0.11;
    };
    check('方位分配：6 路及以上在 [-60, 60] 上等距铺开，偶数路数关于 0 对称，奇数路数有一路在正前',
      even(6) && even(7) && even(8) && even(9) && even(20) &&
      S.spatialAzimuths(6)[1] === -36 && S.spatialAzimuths(7)[3] === 0 &&
      S.spatialAzimuths(9)[1] === -45 && S.spatialAzimuths(20)[19] === 60,
      { six: S.spatialAzimuths(6), eight: S.spatialAzimuths(8), nine: S.spatialAzimuths(9) });
  }

  // —— 按窗口位置定位：窗口中心相对参照显示器中心的方向；挤在一起的拉开；手动位置覆盖 ——
  {
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    // 主显示器 1600×900 在左，右边是一块 1280×800（与 chrome.system.display 同一坐标系）
    const MAIN = { id: 'm', name: '', isPrimary: true, bounds: { left: 0, top: 0, width: 1600, height: 900 } };
    const SIDE = { id: 's', name: 'DELL U2720Q', isPrimary: false, bounds: { left: 1600, top: 0, width: 1280, height: 800 } };
    const LEFTSIDE = { id: 'l', name: '', isPrimary: false, bounds: { left: -1920, top: 0, width: 1920, height: 1080 } };
    const displays = [MAIN, SIDE];
    const leftHalf = { left: 0, top: 25, width: 800, height: 875 };
    const rightHalf = { left: 800, top: 25, width: 800, height: 875 };
    const centered = { left: 200, top: 50, width: 1200, height: 800 };
    const onSide = { left: 1700, top: 50, width: 1080, height: 700 };
    const plan = (tabs, windows, over = {}) => S.spatialPlan({ enabled: true, tabs, windows, displays, refId: '', manual: {}, ...over });
    const azOf = (p) => p.map((x) => x.az);

    check('窗口方向：居中的窗口是正前，左半屏 / 右半屏约 ±26.6°，右边那块显示器中央的窗口在 60° 以外（未夹）；左边的屏幕是负值',
      S.windowAzimuth(centered, MAIN) === 0 && S.windowAzimuth(leftHalf, MAIN) === -26.6 && S.windowAzimuth(rightHalf, MAIN) === 26.6 &&
      S.windowAzimuth(onSide, MAIN) === 60.9 && S.windowAzimuth({ left: -1500, top: 0, width: 1000, height: 800 }, MAIN) < -60 &&
      S.windowAzimuth(undefined, MAIN) === null && S.windowAzimuth(centered, null) === null,
      { left: S.windowAzimuth(leftHalf, MAIN), side: S.windowAzimuth(onSide, MAIN) });
    check('参照显示器：选了哪块用哪块，没选或那块已经拔掉时用主显示器；以右边那块为正前时，它上面的窗口是正前、主显示器上的在左边',
      S.refDisplayOf(displays, 's') === SIDE && S.refDisplayOf(displays, '') === MAIN && S.refDisplayOf(displays, 'gone') === MAIN &&
      S.refDisplayOf([], '') === null && S.windowAzimuth({ left: 1600, top: 0, width: 1280, height: 800 }, SIDE) === 0 &&
      S.windowAzimuth(centered, SIDE) < -60);
    check('窗口在哪块显示器上：按中心点算；都不在时取最近的那块',
      S.displayAt(displays, 800, 450) === MAIN && S.displayAt(displays, 2000, 400) === SIDE &&
      S.displayAt(displays, 3500, 400) === SIDE && S.displayAt([], 0, 0) === null);

    const gaps = (a) => a.slice(1).every((v, i) => v - a[i] >= 30 - 0.15);
    check('拉开：挤在一起的几路围着它们的平均方向等距排开（相邻 30°），已经分开的不动，靠边时推回 [-60, 60]，放不下时均匀铺开',
      same(S.spreadAzimuths([0, 0]), [-15, 15]) && same(S.spreadAzimuths([0, 0, 0]), [-30, 0, 30]) &&
      same(S.spreadAzimuths([-26.6, 26.6]), [-26.6, 26.6]) && same(S.spreadAzimuths([-10, 10]), [-15, 15]) &&
      same(S.spreadAzimuths([60, 61]), [30, 60]) && same(S.spreadAzimuths([-80, -70, 0]), [-60, -30, 0]) &&
      same(S.spreadAzimuths([0, 0, 0, 0, 0]), [-60, -30, 0, 30, 60]) &&
      same(S.spreadAzimuths([0, 0, 0, 0, 0, 0]), [-60, -36, -12, 12, 36, 60]) && same(S.spreadAzimuths([]), []) &&
      // 先合并的一簇拉开之后又碰上左边那一路：再合并一次
      gaps(S.spreadAzimuths([-20, 0, 5, 10])),
      { two: S.spreadAzimuths([0, 0]), edge: S.spreadAzimuths([60, 61]), chain: S.spreadAzimuths([-20, 0, 5, 10]) });
    {
      // 任意输入：结果有序、都在 [-60, 60] 里、相邻至少 30°（或者放不下时均匀铺开）
      let seed = 7;
      const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      let bad = null;
      for (let k = 0; k < 500 && !bad; k++) {
        const n = 1 + Math.floor(rnd() * 5);
        const want = Array.from({ length: n }, () => Math.round((rnd() * 200 - 100) * 10) / 10).sort((a, b) => a - b);
        const got = S.spreadAzimuths(want);
        if (got.length !== n || !got.every((v) => v >= -60 && v <= 60) || !gaps(got)) bad = { want, got };
      }
      check('拉开（500 组随机输入）：结果有序、都在 [-60, 60] 里、相邻至少 30°', bad === null, bad);
    }

    // 标签 1 在右半屏的窗口 10，标签 2 在左半屏的窗口 20：顺序与左右无关，只看窗口在哪
    const lr = plan([{ id: 1, windowId: 10, index: 0 }, { id: 2, windowId: 20, index: 0 }], { 10: rightHalf, 20: leftHalf });
    check('定位按窗口：右半屏窗口里的标签在右、左半屏的在左，不按标签顺序；带上未拉开的方向和所在显示器',
      same(azOf(lr), [26.6, -26.6]) && lr[0].raw === 26.6 && lr[0].screen === '主显示器' && lr[0].manual === null, lr);
    const oneWin = plan([{ id: 1, windowId: 10, index: 3 }, { id: 2, windowId: 10, index: 7 }], { 10: centered });
    check('同一个窗口里的两路：围着窗口的方向拉开到 ±15°，标签栏里靠左的在左', same(azOf(oneWin), [-15, 15]), oneWin);
    // 窗口 20 拖到右边那块显示器上
    const moved = plan([{ id: 1, windowId: 10, index: 0 }, { id: 2, windowId: 20, index: 0 }], { 10: centered, 20: onSide });
    check('窗口移到右边的显示器：它里面的标签跑到右边（夹在 60°），显示器名字跟着变；另一路留在正前',
      same(azOf(moved), [0, 60]) && moved[1].screen === 'DELL U2720Q' && moved[1].raw === 60.9, moved);
    // 标签 2 被拖进窗口 10（windowId 变了）：两路在同一个窗口里
    const attached = plan([{ id: 1, windowId: 10, index: 0 }, { id: 2, windowId: 10, index: 1 }], { 10: rightHalf, 20: leftHalf });
    check('标签拖进别的窗口：跟着新窗口走（两路都在右半屏的方向上、再拉开）', same(azOf(attached), [11.6, 41.6]), attached);
    const refSide = plan([{ id: 1, windowId: 10, index: 0 }, { id: 2, windowId: 20, index: 0 }], { 10: centered, 20: onSide }, { refId: 's' });
    check('换参照显示器：以右边那块为正前时，主显示器上的窗口在左边尽头、右边那块上的靠近正前', refSide[0].az === -60 && Math.abs(refSide[1].az) < 5, refSide);
    const threeScreens = S.spatialPlan({ enabled: true, displays: [LEFTSIDE, MAIN, SIDE], refId: '', manual: {},
      tabs: [{ id: 1, windowId: 1, index: 0 }, { id: 2, windowId: 2, index: 0 }, { id: 3, windowId: 3, index: 0 }],
      windows: { 1: { left: -1500, top: 0, width: 1000, height: 800 }, 2: centered, 3: onSide } });
    check('三块显示器左中右各一个窗口：声音左、中、右', same(azOf(threeScreens), [-60, 0, 60]), threeScreens);

    const unknown = plan([{ id: 1, windowId: 10, index: 0 }, { id: 2, windowId: 20, index: 1 }], { 10: centered }, { displays: [] });
    check('读不到显示器或窗口（最小化）时当作正前，按标签顺序拉开；不写显示器',
      same(azOf(unknown), [-15, 15]) && unknown.every((p) => p.raw === null && p.screen === null), unknown);

    const two = [{ id: 1, windowId: 10, index: 0 }, { id: 2, windowId: 20, index: 0 }];
    const wins = { 10: rightHalf, 20: leftHalf };
    const man = plan(two, wins, { manual: { 2: 45 } });
    const manBoth = plan(two, wins, { manual: { 1: -50, 2: -50 } });
    check('手动位置覆盖自动位置：被放的那路用手动方位（来自窗口的方向照旧记着），别的仍按窗口；手动的不被拉开',
      same(azOf(man), [26.6, 45]) && man[1].manual === 45 && man[1].raw === -26.6 && man[0].manual === null &&
      same(azOf(manBoth), [-50, -50]), { man, manBoth });
    const solo = [{ id: 1, windowId: 20, index: 0 }];
    check('只有一路在发声：也按窗口方向定位（左半屏 -26.6°，窗口在参照显示器正中时 0°，不是直连），被手动放过就用手动的',
      plan(solo, wins)[0].az === -26.6 && plan(solo, wins)[0].raw === -26.6 &&
      plan(solo, { 20: centered })[0].az === 0 && plan(solo, wins, { manual: { 1: 30 } })[0].az === 30 &&
      plan(solo, {}, { displays: [] })[0].az === 0, { left: plan(solo, wins), centered: plan(solo, { 20: centered }) });
    const offPlan = plan(two, wins, { enabled: false, manual: { 1: 30 } });
    check('开关关着：全部直连，手动位置也不生效', offPlan.every((p) => p.az === null && p.manual === null), offPlan);
    check('手动位置的存储值：只认非负整数标签 id 与有限数，方位夹回 [-60, 60]',
      same(S.parseManual({ 5: 30, 6: 90, 7: -200, x: 1, '-1': 3, 8: 'left', 9: Number.NaN, 10: 12.34 }), { 5: 30, 6: 60, 7: -60, 10: 12.3 }) &&
      same(S.parseManual(null), {}) && same(S.parseManual([1, 2]), {}));
    check('parseSettings：参照显示器缺字段时是主显示器（空串），字符串原样保留',
      S.parseSettings({ hosts: [] }).spatialRef === '' && S.parseSettings({ hosts: [], spatialRef: '2300000001' }).spatialRef === '2300000001' &&
      S.parseSettings({ hosts: [], spatialRef: 3 }).spatialRef === '');

    // 弹窗的状态：唯一一路被手动放过时算定位（active），位置来源跟着带到弹窗
    const placed = { graph: true, running: true, media: 1, playing: 1, bypass: 0, on: true, panner: true, az: 30, at: 30,
      poseFrames: 0, poseAgeMs: null, turnErr: null };
    const soloManual = S.spatialStatusOf({ enabled: true, tabs: [{ title: 'a', current: true, web: true, report: placed,
      plan: { id: 9, az: 30, raw: -26.6, manual: 30, screen: '主显示器' } }] });
    check('弹窗状态：唯一一路被手动放过是 active 并确认已生效；标签 id、手动方位、窗口方向和显示器带到弹窗',
      soloManual.state === 'active' && soloManual.confirmed === 1 && soloManual.tabs[0].id === 9 && soloManual.tabs[0].manual === 30 &&
      soloManual.tabs[0].raw === -26.6 && soloManual.tabs[0].screen === '主显示器' && soloManual.tabs[0].az === 30, soloManual);
  }

  // —— 弹窗里的工作状态：页面报告的校验、判定和文字。后台发过方位不算数，页面报告与分配一致才算 ——
  {
    // 一份「已生效」的页面报告：音频图在跑、接着一个在出声的媒体、声像节点在分配的方位上、姿态新鲜、朝向跟上了
    const good = (az) => ({ graph: true, running: true, media: 1, playing: 1, bypass: 0, on: true, panner: true, az, at: az,
      poseFrames: 40, poseAgeMs: 30, turnErr: 0.5 });
    // 直连：没有声像节点
    const direct = { ...good(0), on: false, panner: false, at: null };
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    // 给人看的句子里不该出现的内部名词
    const JARGON = /panner|listener|host|content|script|AudioContext|context|节点|音频图/i;

    check('页面报告：字段齐全、类型对的被接受，多余字段不看；类型不对、负数、不是有限数、缺字段的整份不认',
      same(S.parsePageReport({ ...good(-30), extra: { x: 1 } }), good(-30)) &&
      same(S.parsePageReport(direct), direct) &&
      [null, undefined, 'report', 7, [good(0)], {}, { ...good(0), graph: 1 }, { ...good(0), running: 'yes' },
        { ...good(0), media: -1 }, { ...good(0), media: 1.5 }, { ...good(0), playing: '1' }, { ...good(0), bypass: -1 },
        { ...good(0), on: null },
        { ...good(0), panner: undefined }, { ...good(0), az: Number.NaN }, { ...good(0), at: 'left' },
        { ...good(0), at: Number.POSITIVE_INFINITY }, { ...good(0), poseFrames: -3 }, { ...good(0), poseAgeMs: -1 },
        { ...good(0), poseAgeMs: 'now' }, { ...good(0), turnErr: -2 }, { ...good(0), turnErr: Number.NaN },
        (() => { const { media, ...rest } = good(0); void media; return rest; })(),
        (() => { const { bypass, ...rest } = good(0); void bypass; return rest; })(),
      ].every((bad) => S.parsePageReport(bad) === null));
    const noGraph = { graph: false, running: false, media: 0, playing: 0, bypass: 1, on: true, panner: false, az: -30, at: null,
      poseFrames: 3, poseAgeMs: 20, turnErr: null };
    check('页面报告：形状对、但页面一侧不可能出现的组合也整份不认（在出声的比接上的多、没有音频图却在运行或有节点、没有节点却有方位、没收到姿态却有帧龄）',
      same(S.parsePageReport(noGraph), noGraph) &&
      [{ ...good(0), playing: 2 }, { ...noGraph, running: true }, { ...noGraph, panner: true, at: -30 }, { ...noGraph, media: 1 },
        { ...noGraph, turnErr: 0 }, { ...direct, at: 10 }, { ...good(0), poseFrames: 0 }, { ...good(0), poseFrames: 0, poseAgeMs: null },
      ].every((bad) => S.parsePageReport(bad) === null) &&
      S.parsePageReport({ ...good(0), poseFrames: 0, poseAgeMs: null, turnErr: null }) !== null);

    const C = S.spatialConfirmOf;
    const why = (az, over) => { const c = C(az, { ...good(az ?? 0), ...over }); return c.kind === 'no' ? c.reason : c.kind; };
    check('页面确认的三种结果：页面报告与分配一致是已生效，对不上是没有生效并带原因，没有报告是没有回答（不猜）',
      same(C(-30, good(-30)), { kind: 'ok' }) && same(C(-30, null), { kind: 'no-answer' }) &&
      same(C(-30, { ...good(-30), on: false, panner: false, at: null }), { kind: 'no', reason: 'not-placed' }) &&
      same(C(null, null), { kind: 'no-answer' }) && same(C(null, direct), { kind: 'ok' }),
      { ok: C(-30, good(-30)), none: C(-30, null) });
    check('没有生效的原因逐个分得开：音频图没建、没有接上媒体、被挂起、没有收到方位、不在分配的方位上、有声音没有经过扩展、接上的媒体没有在播、本该直连却还停着',
      why(-30, { graph: false, running: false, media: 0, playing: 0, on: true, panner: false, at: null }) === 'no-graph' &&
      why(-30, { media: 0, playing: 0 }) === 'no-media' &&
      why(-30, { running: false }) === 'suspended' &&
      why(-30, { on: false }) === 'not-placed' && why(-30, { panner: false, at: null }) === 'not-placed' &&
      why(-30, { az: 30, at: 30 }) === 'elsewhere' && why(-30, { at: -12 }) === 'elsewhere' && why(-30, { at: null }) === 'elsewhere' &&
      why(-30, { bypass: 1 }) === 'bypass' && why(-30, { bypass: 2, playing: 0 }) === 'bypass' &&
      why(-30, { playing: 0 }) === 'idle' &&
      why(null, { az: -30, at: -30 }) === 'stuck' && why(null, { on: false, az: 0, at: 0 }) === 'stuck' &&
      C(null, { ...direct, on: true }).kind === 'ok' && C(null, { ...direct, bypass: 3 }).kind === 'ok',
      { elsewhere: C(-30, { ...good(-30), at: -12 }), stuck: C(null, good(-30)) });
    check('页面收到的方位要正是分配的那个数（相邻方位只差 5° 的 25 路也分得开），节点实际位置平滑移动的最后几度算一致',
      why(-30, { az: -25, at: -25 }) === 'elsewhere' && why(-30, { az: -29.9 }) === 'elsewhere' && why(-30, { az: -30.01 }) === 'ok' &&
      why(-55, { az: -60, at: -57 }) === 'elsewhere' && why(-55, { at: -57 }) === 'ok');
    check('没有生效时带上页面里实际的方位；位置平滑移动的最后几度算一致，再远就不算',
      same(C(-30, { ...good(-30), at: -12 }), { kind: 'no', reason: 'elsewhere', at: -12 }) &&
      same(C(null, good(-30)), { kind: 'no', reason: 'stuck', at: -30 }) &&
      same(C(-30, { ...good(-30), at: null }), { kind: 'no', reason: 'elsewhere' }) &&
      C(60, { ...good(60), at: 56 }).kind === 'ok' && C(60, { ...good(60), at: 54 }).kind === 'no' &&
      C(0, good(0)).kind === 'ok');

    const tab = (title, report, over = {}) => ({ title, current: false, web: true, report, ...over });
    // 后台给每个标签带上它算出的位置（spatialPlan 的结果）。这里的用例只关心确认与文字，
    // 位置用旧的按顺序分配表补上：两路以上 -> spatialAzimuths(n)，否则直连
    const statusOf = (o) => {
      const table = o.enabled && o.tabs.length >= 2 ? S.spatialAzimuths(o.tabs.length) : [];
      return S.spatialStatusOf({ ...o, tabs: o.tabs.map((t, i) => (t.plan ? t : {
        ...t, plan: { id: i + 1, az: table[i] ?? null, raw: null, manual: null, screen: null } })) });
    };
    // 标签被拖动换了位置：后台没有重新分配，页面停在它实际收到的方位上，对照的是后台实际发出的那一个
    const swapped = statusOf({ enabled: true, tabs: [tab('b', good(30), { sent: 30 }), tab('a', good(-30), { sent: -30 })] });
    const sentOff = statusOf({ enabled: true, tabs: [tab('a', direct, { sent: null }), tab('b', good(30), { sent: 30 })] });
    const unsent = statusOf({ enabled: true, tabs: [tab('b', good(30)), tab('a', good(-30))] });
    check('定位时对照后台实际发给每个标签的方位：换了位置的标签照实写它所在的方位并确认已生效；后台发的是直连就按直连核对；后台没有记录时按当前顺序算',
      same(swapped.tabs.map((t) => t.az), [30, -30]) && swapped.confirmed === 2 &&
      sentOff.tabs[0].az === null && sentOff.tabs[0].confirm.kind === 'ok' && sentOff.confirmed === 2 &&
      same(unsent.tabs.map((t) => t.az), [-30, 30]) && unsent.confirmed === 0 &&
      statusOf({ enabled: false, tabs: [tab('a', direct, { sent: 30 })] }).tabs[0].az === null,
      { swapped: swapped.tabs.map((t) => [t.az, t.confirm.kind]), unsent: unsent.tabs.map((t) => [t.az, t.confirm.kind]) });
    const off = statusOf({ enabled: false, tabs: [tab('a', direct), tab('b', direct)] });
    const silent = statusOf({ enabled: true, tabs: [] });
    const single = statusOf({ enabled: true, tabs: [tab('a', direct, { current: true })] });
    const two = statusOf({ enabled: true, tabs: [tab('a', good(-30), { current: true }), tab('b', good(30))] });
    const three = statusOf({ enabled: true, tabs: [tab('a', good(-60)), tab('b', good(0)), tab('c', good(60))] });
    const line = (s) => S.spatialLineOf(s).text;
    check('关闭、无声音、单标签居中分别显示；单标签保留居中卡片，健康多标签显示确认标记',
      off.state === 'off' && off.tabs.every((t) => t.az === null) && /关闭/.test(line(off)) && S.spatialRowsOf(off).length === 0 &&
      silent.state === 'silent' && /无声音/.test(line(silent)) && S.spatialRowsOf(silent).length === 0 &&
      single.state === 'single' && single.tabs[0].az === null && /居中/.test(line(single)) && S.spatialRowsOf(single).length === 1 &&
      two.state === 'active' && same(two.tabs.map((t) => t.az), S.spatialAzimuths(2)) &&
      same(three.tabs.map((t) => t.az), S.spatialAzimuths(3)) &&
      [two, three].every((s) => /✓/.test(line(s)) && S.spatialLineOf(s).tone === 'ok') &&
      two.tabs[0].current && !two.tabs[1].current, { off: line(off), silent: line(silent), single: line(single), two: line(two) });

    // 三种确认结果的每一种组合：只有全部已生效才显示成功图形。
    const kinds = { ok: (az) => good(az), no: () => ({ ...good(0), graph: false, running: false, media: 0, playing: 0, on: false, panner: false, at: null, turnErr: null }), none: () => null };
    const combos = [];
    for (const a of Object.keys(kinds)) for (const b of Object.keys(kinds)) for (const c of Object.keys(kinds)) {
      const az = S.spatialAzimuths(3);
      const s = statusOf({ enabled: true, tabs: [a, b, c].map((k, i) => tab(k, kinds[k](az[i]))) });
      const l = S.spatialLineOf(s);
      const all = a === 'ok' && b === 'ok' && c === 'ok';
      combos.push(l.text.includes('✓') === all && (l.tone === 'ok') === all &&
        s.confirmed === [a, b, c].filter((k) => k === 'ok').length);
    }
    const partial = statusOf({ enabled: true, tabs: [tab('a', good(-30)), tab('b', null)] });
    const none = statusOf({ enabled: true, tabs: [tab('a', null), tab('b', null)] });
    check('任一标签未知或失败就不显示整体成功；27 种组合保留确认边界，部分生效标明比例',
      combos.length === 27 && combos.every(Boolean) && !line(partial).includes('✓') && line(partial).includes('1/2') &&
      line(none).includes('?') && S.spatialLineOf(none).tone === 'bad', { partial: line(partial), none: line(none) });

    const row = (confirm, over = {}) => S.spatialConfirmLine({ title: 't', current: false, web: true, az: -30, confirm, ...over });
    const reasons = ['no-graph', 'no-media', 'suspended', 'not-placed', 'elsewhere', 'bypass', 'idle', 'stuck'];
    const rows = [row({ kind: 'ok' }), row({ kind: 'no-answer' }), row({ kind: 'no-answer' }, { web: false }),
      ...reasons.map((reason) => row({ kind: 'no', reason })), ...reasons.map((reason) => row({ kind: 'no', reason, at: 30 }))];
    check('每个标签下面的那一句：已生效只给页面确认过的；没有回答写明无法确认；没有生效的各写各的原因，被挂起的让人点一下页面',
      rows[0].tone === 'ok' && /确认已生效/.test(rows[0].text) &&
      rows.slice(1).every((r) => r.tone === 'bad' && !/确认已生效|工作中/.test(r.text)) &&
      /没有回答/.test(rows[1].text) && /无法确认/.test(rows[1].text) && /进不去/.test(rows[2].text) && /无法确认/.test(rows[2].text) &&
      new Set(rows.slice(3, 11).map((r) => r.text)).size === 8 &&
      /点一下/.test(row({ kind: 'no', reason: 'suspended' }).text) &&
      /没有经过扩展/.test(row({ kind: 'no', reason: 'bypass' }).text) && !/经过扩展/.test(row({ kind: 'no', reason: 'idle' }).text) &&
      /右 30°/.test(row({ kind: 'no', reason: 'elsewhere', at: 30 }).text) && /右 30°/.test(row({ kind: 'no', reason: 'stuck', at: 30 }).text),
      rows.map((r) => r.text));

    // 本该直连的标签，页面却报声像节点还在：不能照写「普通立体声」「保持居中」
    const offStuck = statusOf({ enabled: false, tabs: [tab('a', good(-30)), tab('b', direct)] });
    const singleStuck = statusOf({ enabled: true, tabs: [tab('a', good(30))] });
    check('开关关着或只有 1 个在发声时，页面报告还停在原来的位置上就照实说，并把那个标签列出来',
      line(offStuck).includes('!') && S.spatialRowsOf(offStuck).length === 1 && S.spatialRowsOf(offStuck)[0].title === 'a' &&
      line(singleStuck).includes('!') && S.spatialRowsOf(singleStuck).length === 1 &&
      S.spatialLineOf(offStuck).tone === 'bad' && S.spatialLineOf(singleStuck).tone === 'bad',
      { off: line(offStuck), single: line(singleStuck) });

    // 开关关着或只有 1 个在发声时，扩展进得去的页面没有回答：不能照写「普通立体声」「保持居中」
    const offSilent = statusOf({ enabled: false, tabs: [tab('a', null), tab('b', direct)] });
    const singleSilent = statusOf({ enabled: true, tabs: [tab('a', null)] });
    const offInner = statusOf({ enabled: false, tabs: [tab('a', null, { web: false })] });
    check('开关关着或只有 1 个在发声时，有页面没有回答就写无法确认并把它列出来；扩展进不去的页面里本来就没有定位，不列',
      line(offSilent).includes('?') && S.spatialLineOf(offSilent).tone === 'bad' &&
      S.spatialRowsOf(offSilent).length === 1 && S.spatialRowsOf(offSilent)[0].title === 'a' &&
      line(singleSilent).includes('?') && S.spatialRowsOf(singleSilent).length === 1 &&
      /关闭/.test(line(offInner)) && S.spatialRowsOf(offInner).length === 0,
      { off: line(offSilent), single: line(singleSilent), inner: line(offInner) });

    check('方位的说法：0 是正前，负在左、正在右，带度数；小数留一位；不定位是居中',
      S.azLabel(0) === '正前' && S.azLabel(-60) === '左 60°' && S.azLabel(30) === '右 30°' &&
      S.azLabel(17.14) === '右 17.1°' && S.azLabel(-0.01) === '正前' && S.azLabel(null) === '居中' &&
      same(S.spatialAzimuths(7).map(S.azLabel), ['左 60°', '左 40°', '左 20°', '正前', '右 20°', '右 40°', '右 60°']));

    check('标签标题：压成一行，超过 200 个字符截短并以省略号结尾，不切坏表情符号；没有标题时用域名',
      S.tabTitleOf('  多行\n标题  ', 'https://a.test/') === '多行 标题' &&
      Array.from(S.tabTitleOf('长'.repeat(300), undefined)).length === 200 && S.tabTitleOf('长'.repeat(300), undefined).endsWith('…') &&
      S.tabTitleOf('长'.repeat(120), undefined) === '长'.repeat(120) &&
      S.tabTitleOf('😀'.repeat(200), undefined) === '😀'.repeat(200) &&
      S.tabTitleOf('', 'https://www.example.com/x') === 'example.com' && S.tabTitleOf(undefined, undefined).length > 0);

    // —— 头部追踪在当前标签里有没有用上 ——
    const H = (head, tabSeen) => S.headPageOf({ head, tab: tabSeen }).state;
    const streaming = { state: 'streaming', hz: 40 };
    const page = (over = {}) => ({ web: true, report: { ...good(0), ...over } });
    check('头部追踪的页面确认：开关关着是未启用；后台此刻没有在收姿态时不看页面（哪怕页面报告一切正常）',
      H({ state: 'off' }, page()) === 'off' &&
      ['unsupported', 'connecting', 'no-host', 'forbidden', 'host-failed', 'needs-auth', 'unauthorized', 'unavailable', 'no-headphones', 'waiting']
        .every((state) => H({ state }, page()) === 'idle') &&
      H({ state: 'streaming', hz: 0 }, page()) === 'idle' && H({ state: 'streaming' }, page()) === 'idle');
    check('头部追踪的页面确认：后台在收姿态时，页面最近收到了、有声音经过扩展、音频在跑、朝向跟上了，才算在跟随；缺哪一项说哪一项',
      H(streaming, page()) === 'following' &&
      H(streaming, null) === 'no-tab' &&
      H(streaming, { web: true, report: null }) === 'no-answer' &&
      H(streaming, page({ poseAgeMs: null })) === 'not-received' && H(streaming, page({ poseAgeMs: 2500 })) === 'not-received' &&
      H(streaming, page({ poseAgeMs: 1900 })) === 'following' &&
      H(streaming, page({ graph: false, running: false, media: 0, turnErr: null })) === 'no-audio' && H(streaming, page({ media: 0 })) === 'no-audio' &&
      H(streaming, page({ running: false })) === 'suspended' &&
      H(streaming, page({ turnErr: null })) === 'lagging' && H(streaming, page({ turnErr: 45 })) === 'lagging' &&
      H(streaming, page({ turnErr: 15 })) === 'following' &&
      S.headPageOf({ head: streaming, tab: { web: false, report: null } }).web === false);
    const states = ['off', 'idle', 'no-tab', 'no-answer', 'not-received', 'no-audio', 'suspended', 'lagging', 'following'];
    const lines = states.map((state) => S.headPageLine({ state, web: true }));
    check('头部追踪的那一句：关着写未启用、位置固定、不随转头变化；后台没在收时不另起一行；只有在跟随才是确认的语气，其余各说各的情况',
      /未启用/.test(lines[0].text) && /固定/.test(lines[0].text) && /不随转头变化/.test(lines[0].text) && lines[0].tone === '' &&
      lines[1] === null && lines[8].tone === 'ok' && lines.slice(2, 8).every((l) => l.tone !== 'ok') &&
      new Set(lines.filter(Boolean).map((l) => l.text)).size === 8 &&
      /没有收到/.test(lines[4].text) && /点一下/.test(lines[6].text) &&
      /进不去/.test(S.headPageLine({ state: 'no-answer', web: false }).text), lines.map((l) => l?.text ?? null));

    const said = [off, silent, single, two, three, partial, none, offStuck, singleStuck, offSilent, singleSilent].map(line)
      .concat(rows.map((r) => r.text), lines.filter(Boolean).map((l) => l.text), [S.headPageLine({ state: 'no-answer', web: false }).text]);
    check('给人看的句子里没有内部名词', said.every((t) => !JARGON.test(t)), said.filter((t) => JARGON.test(t)));
  }

  // —— 暂停/恢复状态机：只恢复被本功能暂停的元素 ——
  const frame = () => {
    const els = [];
    const win = {};
    const doc = { querySelectorAll: () => els };
    const sweep = loadShared({ window: win, document: doc, Object }).wsMediaSweep;
    return { els, win, sweep };
  };
  {
    const f = frame();
    const playing = new FakeMedia('playing', false);
    const already = new FakeMedia('already', true);   // 进入暂停前就是暂停的
    const detached = new FakeMedia('detached', false); // new Audio()，不在 DOM 上
    f.els.push(playing, already);
    f.win.__wsMedia = () => [detached, playing];
    const n1 = await f.sweep('pause', 'T1', 50);
    const afterPause = [playing.paused, already.paused, detached.paused];
    const n2 = await f.sweep('resume', 'T1', 50);
    check('暂停只碰在播的（含游离 Audio），恢复只放记过的',
      n1 === 2 && afterPause.every(Boolean) && n2 === 2 && !playing.paused && !detached.paused && already.paused,
      { n1, n2, already: already.paused });
    const n3 = await f.sweep('resume', 'T1', 50);
    check('恢复后记录清空，重复恢复不再动', n3 === 0);
  }
  {
    const f = frame();
    const a = new FakeMedia('a', false);
    const b = new FakeMedia('b', false);
    f.els.push(a, b);
    await f.sweep('pause', 'T2', 50);
    // 暂停期间用户手动播放 b 并一直播（>takeover），之后又自己暂停 b
    b.play();
    await sleep(80);
    b.pause();
    // a 被短暂“播放→暂停”（三连空格前两下的副作用），不算接手
    a.play(); a.pause();
    await sleep(80);
    const n = await f.sweep('resume', 'T2', 50);
    check('暂停期间被用户接手的不恢复，短暂抖动的照常恢复', n === 1 && !a.paused && b.paused, { n, a: a.paused, b: b.paused });
  }
  {
    const f = frame();
    const a = new FakeMedia('a', false);
    f.els.push(a);
    await f.sweep('pause', 'OLD', 50);
    const n = await f.sweep('resume', 'NEW', 50);
    check('token 不符（上一轮遗留）不恢复', n === 0 && a.paused);
  }
  check('parsePause 兜底', S.parsePause(null).paused === false && S.parsePause({ paused: true, token: 'x' }).token === 'x');
};
